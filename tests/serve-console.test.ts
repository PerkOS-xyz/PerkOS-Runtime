import { describe, expect, it } from 'vitest'
import type { AccountCode, AccountStatus, AccountView, RuntimeStatus } from '../src/shared/contract'
import { type ConsoleAccount, type ConsoleRuntimes, HELP, WIDEST_LINE, accountAtStart, accountLines, signsInAtStart, codeLines, endSignIn, parseCommand, printable, runCommand, statusLine, testLine, walletLines, wrapped } from '../src/server/console'
import { readFileSync } from 'node:fs'
import { readCodeAnswer } from '../src/main/core/account'
import { type Screen, qrLines, qrSquares } from '../src/server/qr'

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
const EVM: AccountView = { wallet: '0x52908400098527886e0f7030069857d2e4169ee7', chain: 'evm', signedInAt: Date.UTC(2026, 10, 12) }
const CODE: AccountCode = { userCode: 'KDWP-RTXN', page: 'https://auth.perkos.xyz/device', expiresAt: 0 }
const LINK = 'https://auth.perkos.xyz/device#KDWP-RTXN'
/** A terminal with room for the picture and colours; output that goes to a file. */
const WIDE: Screen = { columns: 80, rows: 24, colors: 256 }
const PIPED: Screen = { columns: 0, rows: 0, colors: 0 }
/** The lines that are part of a picture: they set black on white. */
const drawn = (lines: string[]): string[] => lines.filter(line => line.includes('\u001b['))
/** A line as it is counted on screen: without what sets its colours. */
const seen = (line: string): string => line.replace(/\u001b\[[0-9;]*m/g, '')
const NO_PICTURE = [
  'To sign this computer in to PerkOS:',
  '  1. On your phone or another computer, open this page:',
  '     https://auth.perkos.xyz/device',
  '  2. Sign in there with your wallet, then type this code:',
  '     KDWP-RTXN',
  "The page shows this computer's name before you approve.",
  'The code works for 10 minutes. Type cancel to stop waiting.',
]

/** An account the test drives: it approves, refuses or leaves a code waiting, and records what was asked. */
function fakeAccount(start: Partial<AccountStatus> = {}, code: AccountCode = CODE) {
  let status: AccountStatus = { canSignIn: false, canSignInWithCode: true, signingIn: false, ...start }
  let settle: { resolve(account: AccountView): void; reject(problem: Error): void } | undefined
  let asking: ((wallet: AccountView, answerBy: number) => void) | undefined
  let waiting: Promise<AccountView> | undefined
  let told = true
  /** How the sign-in ends once the person answered: at once, or when the test says, as when the service is slow. */
  let later: (() => void) | undefined
  let slow = false
  const calls: string[] = []
  /** True from the moment the code is being shown. */
  let codeShown = false
  const account: ConsoleAccount = {
    status: async () => ({ ...status }),
    signInWithCode: (show, ask) => {
      calls.push('signInWithCode')
      const showing = { ...code, expiresAt: Date.now() + 600_000 }
      status = { ...status, signingIn: true, code: showing }
      asking = ask
      const ended = (): void => { const { code: _gone, asked: _answered, answerBy: _by, finishing: _done, ...rest } = status; status = { ...rest, signingIn: false }; waiting = undefined }
      queueMicrotask(() => { codeShown = true; show(showing) })
      waiting = new Promise<AccountView>((resolve, reject) => { settle = { resolve, reject } })
        .then(signedIn => { ended(); status = { ...status, account: signedIn }; return signedIn }, problem => { ended(); throw problem })
      return waiting
    },
    answerSignIn: mine => {
      calls.push(`answerSignIn ${mine}`)
      const asked = status.asked
      // As the real account: the question is taken down at once, so a second answer answers nothing.
      if (asked === undefined) return false
      const { asked: _answered, answerBy: _by, ...rest } = status
      status = { ...rest, finishing: true }
      const finish = (): void => (mine ? settle?.resolve(asked) : settle?.reject(new Error('This computer was not signed in. Its session was ended at PerkOS.')))
      if (slow) later = finish
      else finish()
      return true
    },
    cancelSignIn: () => {
      calls.push('cancelSignIn')
      // As the real account: nothing is left to cancel once the person answered.
      if (status.finishing === true) return
      settle?.reject(new Error(status.asked === undefined ? 'The sign-in was cancelled.' : 'The sign-in was cancelled. Its session was ended at PerkOS.'))
    },
    settled: () => (waiting === undefined ? Promise.resolve() : waiting.then(() => undefined, () => undefined)),
    signOut: async () => { calls.push('signOut'); const { account: _gone, ...rest } = status; status = rest; return told },
  }
  return {
    account, calls,
    codeShown: (): boolean => codeShown,
    /** Someone approves the code on the page with this wallet: the computer now asks whether it is the person's. */
    approve: (who: AccountView = SOLANA, answerBy = Date.now() + 120_000): void => {
      const { code: _used, ...rest } = status
      status = { ...rest, asked: who, answerBy }
      asking?.(who, answerBy)
    },
    refuse: (text: string): void => settle?.reject(new Error(text)),
    unreachable: (): void => { told = false },
    /** The service is slow: what follows the person's answer waits for the test. */
    slowly: (): void => { slow = true },
    finish: (): void => later?.(),
  }
}

/** Every line an account command prints, up to the moment the command returns. */
async function type(line: string, account: ConsoleAccount | undefined, lines: string[] = [], screen?: Screen | (() => Screen)): Promise<string[]> {
  await runCommand(parseCommand(line), fakeRuntimes([]), text => lines.push(text), account, screen === undefined ? undefined : typeof screen === 'function' ? screen : () => screen)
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
    expect(accountLines({ ...none, account: SOLANA })).toEqual(['Signed in to PerkOS as 7xKXtg…gAsU (Solana wallet).', 'Type sign-out to sign this computer out.'])
    expect(accountLines({ ...none, signingIn: true, code: { ...CODE, expiresAt: 1_000_000 + 9 * 60_000 + 1 } }, 1_000_000)).toEqual([
      'A code waits to be approved:  KDWP-RTXN',
      '  https://auth.perkos.xyz/device',
      '10 minutes left. Type sign-in to see it again, or cancel to stop.',
    ])
    expect(accountLines({ ...none, signingIn: true, code: { ...CODE, expiresAt: 1_000_000 + 20_000 } }, 1_000_000)[2]).toContain('1 minute left.')
    expect(accountLines({ ...none, signingIn: true })).toEqual(['A sign-in to PerkOS is waiting on this computer. Type cancel to stop it.'])
    // A wallet that approved and waits for the person's answer is written whole.
    expect(accountLines({ ...none, signingIn: true, asked: SOLANA, answerBy: 5 })).toEqual([
      'A wallet approved the code and waits for your answer:',
      '  7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU  (Solana wallet)',
      'Type yes if it is your wallet, or no if it is not.',
    ])
    // Between the answer and its end nothing is waited for and nothing can be cancelled, and it is said so.
    expect(accountLines({ ...none, signingIn: true, finishing: true })).toEqual(['A sign-in to PerkOS is finishing on this computer. Wait a moment.'])
  })

  it('tells the person where to go and what to type, in the order they do it, where there is no picture', () => {
    // No terminal known, output that goes to a file or a log, a terminal with no colours: words only.
    for (const screen of [undefined, PIPED, { columns: 200, rows: 60, colors: 0 } as Screen]) {
      expect(codeLines({ ...CODE, expiresAt: 1_000_000 + 600_000 }, 1_000_000, screen), JSON.stringify(screen)).toEqual(NO_PICTURE)
      // A link the service gave changes nothing where it cannot be drawn: the person types the code.
      expect(codeLines({ ...CODE, link: LINK, expiresAt: 1_000_000 + 600_000 }, 1_000_000, screen), JSON.stringify(screen)).toEqual(NO_PICTURE)
    }
    // With the name this computer gave, on a line of its own.
    expect(codeLines({ ...CODE, computer: 'Mac mini in the studio', expiresAt: 1_000_000 + 600_000 }, 1_000_000).slice(5, 7)).toEqual([
      'Before you approve, the page shows this computer as:',
      '  Mac mini in the studio',
    ])
    expect(codeLines({ ...CODE, expiresAt: 1_000_000 + 50_000 }, 1_000_000).at(-1)).toBe('The code works for 1 minute. Type cancel to stop waiting.')
  })

  it('draws a QR code of the link the service gave, last, with this computer\'s name right above it and the code under it', () => {
    const lines = codeLines({ ...CODE, link: LINK, computer: 'Mac mini in the studio', expiresAt: 1_000_000 + 600_000 }, 1_000_000, WIDE)
    // The picture is of the link, square for square: not of the page, and not of a link put together here.
    expect(drawn(lines)).toEqual(qrLines(qrSquares(LINK), 256))
    expect(drawn(lines)).not.toEqual(qrLines(qrSquares(CODE.page), 256))
    expect(lines.filter(line => !line.includes('\u001b['))).toEqual([
      'To sign this computer in to PerkOS, scan the QR code below with your phone.',
      'Sign in on the page that opens, with your wallet.',
      'No camera? Open this page and type the code there:',
      '  https://auth.perkos.xyz/device',
      'The code works for 10 minutes. Type cancel to stop waiting.',
      'Before you approve, the page shows this computer as:',
      '  Mac mini in the studio',
      '',
      '',
      'Approve only if the page shows this code:  KDWP-RTXN',
    ])
    // The picture stands between two empty lines, the name with its label right above and only the code after.
    const first = lines.findIndex(line => line.includes('\u001b['))
    expect(lines.slice(first - 3, first)).toEqual(['Before you approve, the page shows this computer as:', '  Mac mini in the studio', ''])
    expect(lines.slice(first, first + 17)).toEqual(drawn(lines))
    expect(lines.slice(first + 17)).toEqual(['', 'Approve only if the page shows this code:  KDWP-RTXN'])
  })

  it('keeps this computer\'s name, the whole picture and the code on a screen of 80 columns by 24 rows, and by 23', () => {
    /** What is still on screen once every line is printed and the cursor stands on the row after the last. */
    const onScreen = (lines: string[], screen: Screen): string[] => {
      // No line here is as wide as the window, so a line is a row.
      for (const line of lines) expect([...seen(line)].length, line).toBeLessThan(screen.columns)
      return lines.slice(Math.max(0, lines.length - (screen.rows - 1)))
    }
    for (const rows of [24, 23]) {
      const screen: Screen = { columns: 80, rows, colors: 256 }
      // A name as a person gives one and the longest a computer has, with the service's link and without.
      for (const code of [{ ...CODE, link: LINK, computer: 'Mac mini in the studio' }, { ...CODE, link: LINK, computer: 'M'.repeat(64) }, { ...CODE, computer: 'M'.repeat(64) }]) {
        const visible = onScreen(codeLines({ ...code, expiresAt: 600_000 }, 0, screen), screen)
        const said = `${rows} rows, ${code.computer.length} letters`
        expect(drawn(visible), said).toHaveLength(17)
        expect(visible, said).toContain('Before you approve, the page shows this computer as:')
        expect(visible, said).toContain(`  ${code.computer}`)
        expect(visible.at(-1), said).toContain('KDWP-RTXN')
      }
    }
  })

  it('draws a QR code of the page alone when the service gave no link, and then asks for the code to be typed', () => {
    const lines = codeLines({ ...CODE, expiresAt: 1_000_000 + 600_000 }, 1_000_000, WIDE)
    expect(drawn(lines)).toEqual(qrLines(qrSquares(CODE.page), 256))
    expect(lines.filter(line => !line.includes('\u001b[') && line !== '')).toEqual([
      'To sign this computer in to PerkOS, scan the QR code below with your phone.',
      'Sign in on the page that opens, with your wallet.',
      'No camera? Open this page on any device:',
      '  https://auth.perkos.xyz/device',
      'The code works for 10 minutes. Type cancel to stop waiting.',
      "The page shows this computer's name before you approve.",
      'Then type this code on the page:  KDWP-RTXN',
    ])
    // With 16 colours it is the same picture, written with the terminal's own black and white.
    expect(drawn(codeLines({ ...CODE, link: LINK }, 0, { ...WIDE, colors: 16 }))).toEqual(qrLines(qrSquares(LINK), 16))
  })

  it('draws no picture in a window too narrow or too short for it, says which, and says nothing of a size it does not know', () => {
    const at = (screen: Screen): string[] => codeLines({ ...CODE, link: LINK, expiresAt: 1_000_000 + 600_000 }, 1_000_000, screen)
    // 29 squares, 4 of margin, 2 of indent and 2 to spare: 37 columns. 17 lines, 2 under them and the cursor's:
    // 20 rows where the line with the code fits the width, and one more where it does not.
    expect(drawn(at({ columns: 52, rows: 20, colors: 256 }))).toHaveLength(17)
    expect(drawn(at({ columns: 37, rows: 21, colors: 256 }))).toHaveLength(17)
    const narrow = at({ columns: 36, rows: 24, colors: 256 })
    expect(narrow).toEqual([...NO_PICTURE.slice(0, 6), 'This window is too narrow for a QR code. Widen it and type sign-in for one.', NO_PICTURE[6]])
    const short = at({ columns: 80, rows: 19, colors: 256 })
    expect(short).toEqual([...NO_PICTURE.slice(0, 6), 'This window is too short for a QR code. Make it taller and type sign-in.', NO_PICTURE[6]])
    // A terminal that does not say its size is not told to change it: that would do nothing.
    for (const unknown of [{ columns: 0, rows: 24, colors: 256 }, { columns: 80, rows: 0, colors: 256 }] as Screen[]) expect(at(unknown), JSON.stringify(unknown)).toEqual(NO_PICTURE)
  })

  it('counts the rows the line under the picture takes: where the window wraps it, the picture needs one row more', () => {
    const tooShort = 'This window is too short for a QR code. Make it taller and type sign-in.'
    const withLink = (columns: number, rows: number): string[] => codeLines({ ...CODE, link: LINK, expiresAt: 600_000 }, 0, { columns, rows, colors: 256 })
    const pageOnly = (columns: number, rows: number): string[] => codeLines({ ...CODE, expiresAt: 600_000 }, 0, { columns, rows, colors: 256 })
    /** The rows from the picture's first line to the line the cursor stands on, in a window so wide. */
    const taken = (lines: string[], columns: number): number => {
      const first = lines.findIndex(line => line.includes('\u001b['))
      return lines.slice(first).reduce((rows, line) => rows + Math.max(1, Math.ceil([...seen(line)].length / columns)), 0) + 1
    }
    // The line under a picture of the link is 52 columns: a window that wide and 20 rows tall holds it all.
    expect(withLink(52, 20).at(-1)).toBe('Approve only if the page shows this code:  KDWP-RTXN')
    expect(withLink(52, 20).at(-1)).toHaveLength(52)
    expect(drawn(withLink(52, 20))).toHaveLength(17)
    expect(taken(withLink(52, 20), 52)).toBe(20)
    // One column less, or twelve, and the line takes two rows: the picture's top would be off a screen of 20
    // rows. Words only there, with the reason, and the picture on 21.
    for (const columns of [51, 40]) {
      const lines = withLink(columns, 20)
      expect(drawn(lines), `${columns}x20`).toEqual([])
      expect(lines, `${columns}x20`).toContain(tooShort)
      expect(lines, `${columns}x20`).toContain('     KDWP-RTXN')
      expect(drawn(withLink(columns, 21)), `${columns}x21`).toHaveLength(17)
      expect(taken(withLink(columns, 21), columns), `${columns}x21`).toBe(21)
    }
    // The line under a picture of the page alone is 43 columns.
    expect(pageOnly(43, 20).at(-1)).toBe('Then type this code on the page:  KDWP-RTXN')
    expect(pageOnly(43, 20).at(-1)).toHaveLength(43)
    expect(drawn(pageOnly(43, 20))).toHaveLength(17)
    expect(taken(pageOnly(43, 20), 43)).toBe(20)
    for (const columns of [42, 40]) {
      const lines = pageOnly(columns, 20)
      expect(drawn(lines), `${columns}x20`).toEqual([])
      expect(lines, `${columns}x20`).toContain(tooShort)
      expect(drawn(pageOnly(columns, 21)), `${columns}x21`).toHaveLength(17)
      expect(taken(pageOnly(columns, 21), columns), `${columns}x21`).toBe(21)
    }
  })

  it('still shows the code when the page is too long an address for any QR code', () => {
    const long = { ...CODE, page: `https://auth.perkos.xyz/${'device/'.repeat(400)}`, expiresAt: 600_000 }
    const lines = codeLines(long, 0, WIDE)
    expect(drawn(lines)).toEqual([])
    expect(lines).toContain('     KDWP-RTXN')
  })

  it('writes no line about a sign-in wider than a terminal of 80 columns, for any code this app takes and a page of 74 letters', () => {
    expect(WIDEST_LINE).toBe(79)
    const page = `https://auth.perkos.xyz/${'d'.repeat(50)}`
    expect(page).toHaveLength(74)
    const code = 'K'.repeat(32)
    // The longest things this app prints: a code of 32, a name of 64, the addresses the three families have.
    const longest: AccountCode = { userCode: code, page, link: `${page}#${code}`, computer: 'M'.repeat(64), expiresAt: 600_000 }
    const tall: Screen = { columns: 200, rows: 100, colors: 256 }
    const waiting = { canSignIn: false, canSignInWithCode: true, signingIn: true }
    const all = [
      ...codeLines(longest, 0), ...codeLines(longest, 0, tall), ...codeLines({ ...longest, link: undefined } as unknown as AccountCode, 0, tall), ...codeLines(longest, 0, { columns: 20, rows: 100, colors: 16 }), ...codeLines(longest, 0, { columns: 200, rows: 5, colors: 16 }),
      ...walletLines(SOLANA, 120_000, 0), ...walletLines(STELLAR, 120_000, 0), ...walletLines(EVM, 5_000, 0),
      ...accountLines({ ...waiting, code: longest }, 0), ...accountLines({ ...waiting, asked: STELLAR, answerBy: 5 }), ...accountLines({ ...waiting, finishing: true }),
      ...accountLines({ ...waiting, signingIn: false }), ...accountLines({ ...waiting, signingIn: false, account: STELLAR }),
    ]
    expect(all.length).toBeGreaterThan(60)
    for (const line of all) expect([...seen(line)].length, line).toBeLessThanOrEqual(WIDEST_LINE)
    // The code and the page are each whole on one line wherever they are written.
    for (const lines of [codeLines(longest, 0), codeLines(longest, 0, tall)]) {
      expect(lines.filter(line => line.includes(code))).toHaveLength(1)
      expect(lines.filter(line => line.includes(page))).toHaveLength(1)
    }
  })

  it('breaks a sentence between words to the width of a terminal, and never inside a word', () => {
    expect(wrapped('Signed in.')).toEqual(['Signed in.'])
    expect(wrapped('')).toEqual([])
    const long = 'Nobody answered in time, so this computer was not signed in. PerkOS could not be told to end its session: nothing on this computer keeps it, and it runs out on its own.'
    const lines = wrapped(long)
    expect(lines.length).toBeGreaterThan(1)
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(WIDEST_LINE)
    expect(lines.join(' ')).toBe(long)
    // A word wider than a line stands whole on a line of its own.
    const address = `https://auth.perkos.xyz/${'d'.repeat(90)}`
    expect(wrapped(`Open ${address} now`)).toEqual(['Open', address, 'now'])
    expect(wrapped('a b c', 3)).toEqual(['a b', 'c'])
  })

  it('prints nothing that moves the cursor, changes the terminal, hides text or turns its direction', () => {
    expect(printable('Mac\u001b[2J\u0007 mini\r\n\u009b31m')).toBe('Mac [2J mini 31m')
    expect(printable('evil\u202egnp.exe\u200b\u2066!\ufeff')).toBe('evil gnp.exe !')
    expect(printable('  two   spaces\tand a tab ')).toBe('two spaces and a tab')
    const lines = codeLines({ ...CODE, computer: 'Mac\u001b[2J\u0007 mini\u202e', expiresAt: 600_000 }, 0)
    expect(lines).toContain('  Mac [2J mini')
    for (const line of lines) expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/)
    // A name that is nothing but such characters is no name.
    expect(codeLines({ ...CODE, computer: '\u001b\u0007', expiresAt: 600_000 }, 0)).toContain("The page shows this computer's name before you approve.")
    // The wallet's address too, though the service writes none with such characters in it.
    expect(walletLines({ ...SOLANA, wallet: '7xKX\u202etg2C\u001b[1m' }, 120_000, 0)[1]).toBe('  7xKX tg2C [1m  (Solana wallet)')
  })

  it('makes a wallet printable before it is cut short: who is signed in is said with no escape and no turn of direction', async () => {
    // Made from their numbers, so that neither stands in this file: the character that starts an escape
    // sequence, and the one that turns the direction text reads in.
    const escape = String.fromCharCode(0x1b)
    const turn = String.fromCharCode(0x202e)
    const long: AccountView = { ...EVM, wallet: `${escape}[2J0x52908400098527886e0f7030069857d2e4169e${turn}e7` }
    const brief: AccountView = { ...EVM, wallet: `${escape}[1;1Hx${turn}` }
    const none: AccountStatus = { canSignIn: false, canSignInWithCode: true, signingIn: false }
    // Cleaned first and cut after: the short form is the two ends of what the question showed whole.
    expect(walletLines(long, 120_000, 0)[1]).toBe('  [2J0x52908400098527886e0f7030069857d2e4169e e7  (Ethereum wallet)')
    expect(accountLines({ ...none, account: long })[0]).toBe('Signed in to PerkOS as [2J0x5…e e7 (Ethereum wallet).')
    expect(accountLines({ ...none, account: brief })[0]).toBe('Signed in to PerkOS as [1;1Hx (Ethereum wallet).')
    // The same through the console: when the sign-in ends, when asked who is signed in, and when sign-in is typed again.
    const fake = fakeAccount()
    const lines = await type('sign-in', fake.account)
    fake.approve(long)
    await expect.poll(() => lines.length).toBeGreaterThan(NO_PICTURE.length)
    await type('yes', fake.account)
    await expect.poll(() => lines.at(-1)).toBe('Signed in to PerkOS as [2J0x5…e e7 (Ethereum wallet).')
    const asked = await type('account', fake.account)
    expect(asked[0]).toBe('Signed in to PerkOS as [2J0x5…e e7 (Ethereum wallet).')
    const again = await type('sign-in', fake.account)
    expect(again.join(' ')).toBe('Already signed in to PerkOS as [2J0x5…e e7 (Ethereum wallet). Type sign-out first to sign in as someone else.')
    for (const line of [...lines, ...asked, ...again, ...accountLines({ ...none, account: brief })]) {
      expect(line.includes(escape), JSON.stringify(line)).toBe(false)
      expect(line.includes(turn), JSON.stringify(line)).toBe(false)
    }
  })

  it('asks whether the wallet that approved is the person\'s, with the whole address and the time that is left', () => {
    expect(walletLines(SOLANA, 1_000_000 + 120_000, 1_000_000)).toEqual([
      'A wallet approved the code. This computer is not signed in yet.',
      '  7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU  (Solana wallet)',
      'Is that your wallet? Compare the whole address, not only its ends.',
      'Type yes to sign this computer in as that wallet, or no if it is not yours.',
      'With no answer in 2 minutes, this computer is not signed in.',
    ])
    // Never the short form: two addresses can share their ends.
    expect(walletLines(STELLAR, 120_000, 0).join('\n')).toContain(STELLAR.wallet)
    expect(walletLines(STELLAR, 120_000, 0).join('\n')).not.toContain('…')
    // Asked again later, it says what is left then, not what there was at first.
    expect(walletLines(SOLANA, 120_000, 30_000).at(-1)).toBe('With no answer in 2 minutes, this computer is not signed in.')
    expect(walletLines(SOLANA, 120_000, 60_000).at(-1)).toBe('With no answer in 1 minute, this computer is not signed in.')
    expect(walletLines(SOLANA, 120_000, 110_000).at(-1)).toBe('With no answer in 10 seconds, this computer is not signed in.')
    expect(walletLines(SOLANA, 120_000, 119_500).at(-1)).toBe('With no answer in 1 second, this computer is not signed in.')
    expect(walletLines(SOLANA, 120_000, 130_000).at(-1)).toBe('With no answer in 1 second, this computer is not signed in.')
    // An Ethereum address is the same in capitals and small letters: said, since wallet apps show it with both.
    expect(walletLines(EVM, 120_000, 0)).toContain('Capital and small letters do not matter in this address.')
    for (const other of [SOLANA, STELLAR]) expect(walletLines(other, 120_000, 0).join('\n')).not.toContain('Capital and small letters')
  })

  it('signs in with a code: prints it, returns to the console, asks about the wallet, and signs in on yes', async () => {
    const fake = fakeAccount()
    const lines = await type('sign-in', fake.account)
    // The console is back with the code on the screen: the person is not kept waiting to type.
    expect(lines.map(line => line.replace(/\d+ minutes/, '10 minutes'))).toEqual(NO_PICTURE)
    expect((await type('account', fake.account))[0]).toBe('A code waits to be approved:  KDWP-RTXN')
    // Typing sign-in again shows the same code and asks for no new one.
    expect((await type('sign-in', fake.account))[4]).toBe('     KDWP-RTXN')
    expect(fake.calls).toEqual(['signInWithCode'])
    // An answer before anything is asked answers nothing.
    expect(await type('yes', fake.account)).toEqual(['Nothing is waiting for an answer.'])

    const answerBy = Date.now() + 120_000
    fake.approve(SOLANA, answerBy)
    // Approved on the page is not signed in here: the console asks, with the whole address.
    const question = walletLines(SOLANA, answerBy, answerBy - 120_000)
    await expect.poll(() => lines.slice(NO_PICTURE.length)).toEqual(question)
    expect(await type('account', fake.account)).toEqual(['A wallet approved the code and waits for your answer:', `  ${SOLANA.wallet}  (Solana wallet)`, 'Type yes if it is your wallet, or no if it is not.'])
    // Typing sign-in again asks the same question again, and starts nothing.
    expect((await type('sign-in', fake.account)).slice(0, 4)).toEqual(question.slice(0, 4))
    expect(fake.calls).toEqual(['signInWithCode', 'answerSignIn true'])

    expect(await type('yes', fake.account)).toEqual([])
    await expect.poll(() => lines.at(-1)).toBe('Signed in to PerkOS as 7xKXtg…gAsU (Solana wallet).')
    expect(await type('account', fake.account)).toEqual(['Signed in to PerkOS as 7xKXtg…gAsU (Solana wallet).', 'Type sign-out to sign this computer out.'])
    const already = await type('sign-in', fake.account)
    expect(already.join(' ')).toBe('Already signed in to PerkOS as 7xKXtg…gAsU (Solana wallet). Type sign-out first to sign in as someone else.')
    for (const line of already) expect(line.length).toBeLessThanOrEqual(WIDEST_LINE)
    expect(await type('no', fake.account)).toEqual(['Nothing is waiting for an answer.'])
    expect(fake.calls.filter(call => call === 'signInWithCode')).toHaveLength(1)
  })

  it('does not sign in on no: says at once that it is ending the sign-in, and how it ended once', async () => {
    const fake = fakeAccount()
    const lines = await type('sign-in', fake.account)
    fake.approve()
    await expect.poll(() => lines.length).toBeGreaterThan(NO_PICTURE.length)
    expect(await type('no', fake.account)).toEqual(['Not signing this computer in. Ending that sign-in at PerkOS...'])
    await expect.poll(() => lines.at(-1)).toBe('This computer was not signed in. Its session was ended at PerkOS.')
    expect(lines.filter(line => line.startsWith('This computer was not signed in.'))).toHaveLength(1)
    expect(lines.join('\n')).not.toContain('Signed in to PerkOS as')
    expect(await type('account', fake.account)).toEqual(['Not signed in to PerkOS (optional). Type sign-in to do it from your phone.'])
  })

  it('between the answer and its end, says a sign-in is finishing and offers nothing to cancel', async () => {
    const fake = fakeAccount()
    fake.slowly()
    const lines = await type('sign-in', fake.account)
    fake.approve()
    await expect.poll(() => lines.length).toBeGreaterThan(NO_PICTURE.length)
    await type('no', fake.account)
    // The service has not answered yet.
    expect(await type('account', fake.account)).toEqual(['A sign-in to PerkOS is finishing on this computer. Wait a moment.'])
    expect(await type('sign-in', fake.account)).toEqual(['A sign-in to PerkOS is finishing on this computer. Wait a moment.'])
    expect(await type('cancel', fake.account)).toEqual(['That sign-in is finishing: there is nothing left to stop.'])
    expect(await type('yes', fake.account)).toEqual(['Nothing is waiting for an answer.'])
    expect(fake.calls).not.toContain('cancelSignIn')
    fake.finish()
    await expect.poll(() => lines.at(-1)).toBe('This computer was not signed in. Its session was ended at PerkOS.')
  })

  it('draws the picture when the code arrives and again when sign-in is typed while it waits, for the terminal as it is then', async () => {
    const fake = fakeAccount({}, { ...CODE, link: LINK })
    // The terminal is asked when something is drawn, not before: the window is too narrow until the code is
    // being shown, and wide from then on.
    let asked = 0
    const widened = (): Screen => { asked += 1; return fake.codeShown() ? WIDE : { ...WIDE, columns: 30 } }
    const lines = await type('sign-in', fake.account, [], widened)
    expect(asked).toBe(1)
    expect(drawn(lines)).toEqual(qrLines(qrSquares(LINK), 256))
    expect(lines.at(-1)).toBe('Approve only if the page shows this code:  KDWP-RTXN')
    // The window was made narrow meanwhile: words only. And wide again: the picture.
    expect(drawn(await type('sign-in', fake.account, [], { ...WIDE, columns: 30 }))).toEqual([])
    expect(drawn(await type('sign-in', fake.account, [], WIDE))).toHaveLength(17)
    // With no terminal told, none is drawn.
    expect(drawn(await type('sign-in', fake.account))).toEqual([])
    expect(fake.calls).toEqual(['signInWithCode'])
  })

  it('says why when the code is refused or nobody approves it, in lines a terminal does not break', async () => {
    const fake = fakeAccount()
    const lines = await type('sign-in', fake.account)
    fake.refuse('The sign-in was refused on the page. Nothing changed on this computer.')
    await expect.poll(() => lines.at(-1)).toBe('The sign-in was refused on the page. Nothing changed on this computer.')
    expect(await type('account', fake.account)).toEqual(['Not signed in to PerkOS (optional). Type sign-in to do it from your phone.'])
    // A long sentence, and one the service wrote with what would clear the screen in it.
    const long = fakeAccount()
    const said = await type('sign-in', long.account)
    const sentence = 'Nobody answered in time, so this computer was not signed in. PerkOS could not be told to end its session: nothing on this computer keeps it, and it runs out on its own.'
    long.refuse(sentence)
    await expect.poll(() => said.slice(NO_PICTURE.length).join(' ')).toBe(sentence)
    expect(said.length - NO_PICTURE.length).toBeGreaterThan(1)
    for (const line of said) expect(line.length).toBeLessThanOrEqual(WIDEST_LINE)
    const rude = fakeAccount()
    const heard = await type('sign-in', rude.account)
    rude.refuse('Too many.\u001b[2J\u001b[1;1H\u001b[32mSigned in to PerkOS\u001b[0m\nA wallet approved')
    await expect.poll(() => heard.at(-1)).toBe('Too many. [2J [1;1H [32mSigned in to PerkOS [0m A wallet approved')
  })

  it('stops waiting on cancel, and says so once', async () => {
    const fake = fakeAccount()
    const lines = await type('sign-in', fake.account)
    expect(await type('cancel', fake.account)).toEqual([])
    await expect.poll(() => lines.at(-1)).toBe('The sign-in was cancelled.')
    expect(lines.filter(line => line === 'The sign-in was cancelled.')).toHaveLength(1)
    expect(await type('cancel', fake.account)).toEqual(['No sign-in is waiting.'])
    expect(fake.calls).toEqual(['signInWithCode', 'cancelSignIn'])
    // Cancelling while a wallet waits for an answer signs nobody in either.
    const asked = fakeAccount()
    const said = await type('sign-in', asked.account)
    asked.approve()
    await expect.poll(() => said.length).toBeGreaterThan(NO_PICTURE.length)
    await type('cancel', asked.account)
    await expect.poll(() => said.at(-1)).toBe('The sign-in was cancelled. Its session was ended at PerkOS.')
  })

  it('on cancel while a wallet waits for an answer, says at once that the sign-in is being ended, and only then', async () => {
    const fake = fakeAccount()
    const lines = await type('sign-in', fake.account)
    fake.approve()
    await expect.poll(() => lines.length).toBeGreaterThan(NO_PICTURE.length)
    // A session came with the wallet, and ending it takes the service a moment: the command itself says a line.
    expect(await type('cancel', fake.account)).toEqual(['Stopping. Ending that sign-in at PerkOS...'])
    await expect.poll(() => lines.at(-1)).toBe('The sign-in was cancelled. Its session was ended at PerkOS.')
    expect(lines.filter(line => line.startsWith('The sign-in was cancelled.'))).toHaveLength(1)
    // A code that waits, or a sign-in in the browser, holds no session: cancel prints nothing of its own.
    const code = fakeAccount()
    await type('sign-in', code.account)
    expect(await type('cancel', code.account)).toEqual([])
    const browser = fakeAccount({ signingIn: true })
    expect(await type('cancel', browser.account)).toEqual([])
    expect(browser.calls).toEqual(['cancelSignIn'])
  })

  it('before the app stops, gives up a sign-in that waits and lets it end, for so long and no longer', async () => {
    // Nothing waits: nothing to wait for.
    const idle = fakeAccount()
    await endSignIn(idle.account, 1_000)
    expect(idle.calls).toEqual(['cancelSignIn'])
    // A wallet waits for an answer: it is given up, and the app waits until that has ended.
    const asked = fakeAccount()
    const said = await type('sign-in', asked.account)
    asked.approve()
    await expect.poll(() => said.length).toBeGreaterThan(NO_PICTURE.length)
    await endSignIn(asked.account, 1_000)
    expect(said.at(-1)).toBe('The sign-in was cancelled. Its session was ended at PerkOS.')
    expect((await asked.account.status()).signingIn).toBe(false)
    // A sign-in that does not end (the service cannot be reached) holds the app for the cap and no longer.
    const stuck = fakeAccount()
    stuck.slowly()
    const lines = await type('sign-in', stuck.account)
    stuck.approve()
    await expect.poll(() => lines.length).toBeGreaterThan(NO_PICTURE.length)
    await type('no', stuck.account)
    const began = Date.now()
    await endSignIn(stuck.account, 60)
    expect(Date.now() - began).toBeGreaterThanOrEqual(50)
    expect(Date.now() - began).toBeLessThan(1_000)
    expect((await stuck.account.status()).signingIn).toBe(true)
  })

  it('draws what the sign-in service really answers: the copy of its answer both repositories keep', () => {
    // tests/fixtures/device-code-answer.json is copied, as it is, from PerkOS-OAuth (tests/fixtures), whose own
    // test holds its real answer against it. If the service's answer changes shape, that test fails there and
    // this copy is replaced: then this test says whether this app still takes the link.
    const answer: unknown = JSON.parse(readFileSync(new URL('./fixtures/device-code-answer.json', import.meta.url), 'utf8'))
    const read = readCodeAnswer(answer)
    if (typeof read === 'string') throw new Error(`the service's answer is not taken: ${read}`)
    expect(read).toEqual({ deviceCode: 'pdc_the-long-code-only-the-computer-has', userCode: 'KDWP-RTXN', page: 'https://auth.perkos.xyz/device', link: 'https://auth.perkos.xyz/device#KDWP-RTXN', expiresIn: 600, interval: 5 })
    const lines = codeLines({ userCode: read.userCode, page: read.page, ...(read.link === undefined ? {} : { link: read.link }), expiresAt: 600_000 }, 0, WIDE)
    expect(drawn(lines)).toEqual(qrLines(qrSquares('https://auth.perkos.xyz/device#KDWP-RTXN'), 256))
  })

  it('does not start a sign-in that cannot be finished', async () => {
    const off = fakeAccount({ canSignInWithCode: false })
    expect(await type('sign-in', off.account)).toEqual(['PerkOS does not offer signing in with a code right now. Try again later.'])
    const browser = fakeAccount({ signingIn: true })
    expect((await type('sign-in', browser.account)).join(' ')).toBe('A sign-in to PerkOS is already waiting on this computer. Type cancel to stop it.')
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
    const said = await type('sign-out', offline.account)
    expect(said.join(' ')).toBe('Signed out of PerkOS on this computer. PerkOS could not be told to end the session there: nothing on this computer can use it any more, and it runs out on its own.')
    for (const line of said) expect(line.length).toBeLessThanOrEqual(WIDEST_LINE)
    expect(await type('account', offline.account)).toEqual(['Not signed in to PerkOS (optional). Type sign-in to do it from your phone.'])
  })

  it('names SIGHUP, which a closed terminal or a dropped connection sends, among the signals the entry file gives to stop (read from its text: running it starts the server)', () => {
    const entry = readFileSync(new URL('../src/server/index.ts', import.meta.url), 'utf8')
    const given = [...entry.matchAll(/^process\.on\('(SIG[A-Z]+)', \(\) => void stop\(\)\)$/gm)].map(match => match[1])
    expect([...given].sort()).toEqual(['SIGHUP', 'SIGINT', 'SIGTERM'])
  })

  it('says so on a computer whose account is not there, and leaves the other commands as they were', async () => {
    expect(await type('sign-in', undefined)).toEqual(['The PerkOS account is not available on this computer.'])
    expect(await type('account', undefined)).toEqual(['The PerkOS account is not available on this computer.'])
    expect(await type('yes', undefined)).toEqual(['The PerkOS account is not available on this computer.'])
    expect(await run('status', fakeRuntimes([sub('claude-code')]))).toEqual(['claude-code (Claude Code): installed, signed in, connected'])
  })
})

describe('the account when the console starts', () => {
  /** Everything the console says about the account at start. */
  async function starts(account: ConsoleAccount, atTerminal: boolean, screen?: Screen): Promise<string[]> {
    const lines: string[] = []
    await accountAtStart(account, text => lines.push(text), screen === undefined ? undefined : () => screen, atTerminal)
    return lines
  }

  it('shows the QR code and the page at once where a person is at the terminal and nobody is signed in', async () => {
    const fake = fakeAccount({}, { ...CODE, link: LINK })
    const lines = await starts(fake.account, true, WIDE)
    // First that it is optional and how to skip it, then everything sign-in prints: nothing was typed.
    expect(lines[0]).toBe('Not signed in to PerkOS. Signing in is optional: type cancel to skip it.')
    expect(lines[1]).toBe('To sign this computer in to PerkOS, scan the QR code below with your phone.')
    expect(lines).toContain('  https://auth.perkos.xyz/device')
    expect(drawn(lines)).toEqual(qrLines(qrSquares(LINK), 256))
    expect(lines.at(-1)).toBe('Approve only if the page shows this code:  KDWP-RTXN')
    expect(fake.calls).toEqual(['signInWithCode'])
    // Skipping it is one word, said once.
    expect(await type('cancel', fake.account)).toEqual([])
    await expect.poll(() => lines.at(-1)).toBe('The sign-in was cancelled.')
    expect(await type('account', fake.account)).toEqual(['Not signed in to PerkOS (optional). Type sign-in to do it from your phone.'])
  })

  it('shows the page and the code in words where the terminal cannot draw the picture', async () => {
    const fake = fakeAccount()
    const lines = await starts(fake.account, true, { columns: 80, rows: 24, colors: 0 })
    expect(lines[0]).toBe('Not signed in to PerkOS. Signing in is optional: type cancel to skip it.')
    expect(lines.slice(1).map(line => line.replace(/\d+ minutes/, '10 minutes'))).toEqual(NO_PICTURE)
    expect(drawn(lines)).toEqual([])
  })

  it('asks PerkOS for nothing where nobody is at the terminal: it says how to sign in', async () => {
    const fake = fakeAccount()
    expect(await starts(fake.account, false, WIDE)).toEqual(['Not signed in to PerkOS (optional). Type sign-in to do it from your phone.'])
    expect(fake.calls).toEqual([])
  })

  it('starts no sign-in where one is not wanted or cannot be had', async () => {
    const signedIn = fakeAccount({ account: SOLANA })
    expect(await starts(signedIn.account, true, WIDE)).toEqual(['Signed in to PerkOS as 7xKXtg…gAsU (Solana wallet).', 'Type sign-out to sign this computer out.'])
    const off = fakeAccount({ canSignInWithCode: false })
    expect(await starts(off.account, true, WIDE)).toEqual(['Not signed in to PerkOS. Signing in with a code is not available right now.'])
    const waiting = fakeAccount({ signingIn: true })
    expect(await starts(waiting.account, true, WIDE)).toEqual(['A sign-in to PerkOS is waiting on this computer. Type cancel to stop it.'])
    expect([...signedIn.calls, ...off.calls, ...waiting.calls]).toEqual([])
  })

  it('decides by four things: a person at the terminal, nobody signed in, a code on offer, no sign-in under way', () => {
    const none: AccountStatus = { canSignIn: false, canSignInWithCode: true, signingIn: false }
    expect(signsInAtStart(none, true)).toBe(true)
    expect(signsInAtStart(none, false)).toBe(false)
    expect(signsInAtStart({ ...none, account: SOLANA }, true)).toBe(false)
    expect(signsInAtStart({ ...none, canSignInWithCode: false }, true)).toBe(false)
    expect(signsInAtStart({ ...none, signingIn: true }, true)).toBe(false)
  })

  it('gives the console back when the sign-in cannot start, and says why', async () => {
    const broken = fakeAccount()
    broken.account.signInWithCode = () => Promise.reject(new Error('Cannot reach PerkOS to start signing in. Check the connection and try again.'))
    expect(await starts(broken.account, true, WIDE)).toEqual([
      'Not signed in to PerkOS. Signing in is optional: type cancel to skip it.',
      'Cannot reach PerkOS to start signing in. Check the connection and try again.',
    ])
  })
})
