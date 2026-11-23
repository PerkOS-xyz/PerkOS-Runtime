import { describe, expect, it } from 'vitest'
import type { AccountCode, AccountStatus, AccountView, RuntimeStatus } from '../src/shared/contract'
import { board } from '../src/server/board'
import { type Command, type ConsoleAccount, type ConsoleRuntimes, HELP, answerRows, cloudLine, connectRows, menuRows, parseCommand, runCommand, signOutRows, statusLine, testLine } from '../src/server/console'
import { type Keyboard, keyboard } from '../src/server/keyboard'
import type { Key } from '../src/server/menu'
import { fakeTerminal } from './helpers/fake-terminal'

const WALLET: AccountView = { wallet: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU', chain: 'solana', signedInAt: Date.UTC(2026, 10, 14) }
const UP: Key = { kind: 'up' }
const DOWN: Key = { kind: 'down' }
const ENTER: Key = { kind: 'enter' }
const STOP: Key = { kind: 'stop' }

function sub(id: string, label: string, cli: Partial<NonNullable<RuntimeStatus['cli']>> = {}): RuntimeStatus {
  return {
    id, label, where: 'Your plan', local: false, subscription: true, state: 'ready', detail: '', models: [], defaultModel: '', actions: [],
    cli: { installed: true, signedIn: true, connected: false, login: `${id} login`, ...cli },
  }
}

/** An account the test drives: a phone approves the code, and the person answers. It records what was asked of it. */
function fakeAccount(start?: AccountView) {
  let current = start
  let code: AccountCode | undefined
  let asked: AccountView | undefined
  let ask: ((wallet: AccountView, answerBy: number) => void) | undefined
  let settle: { resolve(account: AccountView): void; reject(problem: Error): void } | undefined
  let changed: (() => void) | undefined
  /** What follows the person's answer, held back while the service is slow. */
  let later: (() => void) | undefined
  let slow = false
  const calls: string[] = []
  const clear = (): void => { code = undefined; asked = undefined; settle = undefined }
  const account: ConsoleAccount & { get(): AccountView | undefined } = {
    get: () => current,
    status: async (): Promise<AccountStatus> => {
      calls.push('status')
      return {
        canSignIn: false, canSignInWithCode: true, signingIn: settle !== undefined,
        ...(current === undefined ? {} : { account: current }), ...(code === undefined ? {} : { code }),
        ...(asked === undefined ? {} : { asked, answerBy: Date.now() + 120_000 }),
      }
    },
    signInWithCode: (show, asking) => {
      calls.push('signInWithCode')
      ask = asking
      const showing: AccountCode = { userCode: 'KDWP-RTXN', page: 'https://auth.perkos.xyz/device', link: 'https://auth.perkos.xyz/device#KDWP-RTXN', computer: 'Mac mini', expiresAt: Date.now() + 600_000 }
      code = showing
      queueMicrotask(() => show(showing))
      return new Promise<AccountView>((resolve, reject) => { settle = { resolve, reject } }).then(
        signedIn => { clear(); current = signedIn; changed?.(); return signedIn },
        (problem: unknown) => { clear(); throw problem },
      )
    },
    answerSignIn: mine => {
      calls.push(`answer ${mine ? 'yes' : 'no'}`)
      if (asked === undefined) return false
      const wallet = asked
      asked = undefined
      const held = settle
      const finish = (): void => (mine ? held?.resolve(wallet) : held?.reject(new Error('This computer was not signed in. Its session was ended at PerkOS.')))
      if (slow) later = finish
      else finish()
      return true
    },
    cancelSignIn: () => {
      calls.push('cancel')
      const held = settle
      const finish = (): void => held?.reject(new Error('The sign-in was cancelled.'))
      // As the real account at the wallet's question: it is given up at once, and its session takes a moment to end.
      if (slow && asked !== undefined) { asked = undefined; later = finish } else finish()
    },
    settled: async () => undefined,
    signOut: async () => { calls.push('signOut'); current = undefined; changed?.(); return true },
  }
  return {
    account, calls,
    /** Who is told when someone signs in or out, as the core's event does. */
    onChange: (tell: () => void): void => { changed = tell },
    /** The service is slow: what follows the person's answer waits for the test. */
    slowly: (): void => { slow = true },
    finish: (): void => later?.(),
    /** A phone approves the code with this wallet. */
    approve: (wallet: AccountView = WALLET): void => { code = undefined; asked = wallet; ask?.(wallet, Date.now() + 120_000) },
  }
}

/** A console with the arrow keys on, on a terminal of the test's own. */
function start(options: { account?: AccountView; columns?: number; rows?: number; colors?: 0 | 256; statuses?: RuntimeStatus[]; reading?: Promise<void> } = {}) {
  const terminal = fakeTerminal(options.columns ?? 80, options.rows ?? 24, options.colors ?? 0)
  const fake = fakeAccount(options.account)
  const statuses = options.statuses ?? [sub('claude-code', 'Claude Code'), sub('codex', 'Codex', { installed: false, signedIn: false })]
  const acted: string[] = []
  const runtimes: ConsoleRuntimes = {
    // Reading the subscriptions runs the vendors' own programs: it can take a moment, as long as the test says.
    statuses: async () => { await options.reading; return statuses },
    act: async (id, action) => {
      acted.push(`${id} ${action}`)
      const cli = statuses.find(status => status.id === id)?.cli
      if (cli !== undefined && action === 'connect') cli.connected = true
    },
  }
  let stopped = 0
  let codes = 0
  const ran: string[] = []
  const menu: Keyboard = keyboard({
    board: board(terminal.write, terminal.screen),
    screen: terminal.screen,
    pair: () => ({ urls: ['http://192.168.1.20:3170'], pairing: { code: String(42917 + (codes += 1)).padStart(6, '0'), expiresAt: 0 } }),
    served: { port: 3170, dataDir: '/Users/sam/.perkos-agent/data' },
    runtimes,
    account: fake.account,
    stop: () => { stopped += 1 },
    ran: (command: Command, when) => ran.push(`${command.name} ${when}`),
  })
  fake.onChange(() => menu.accountChanged())
  menu.open()
  const press = (...keys: Key[]): void => keys.forEach(key => menu.key(key))
  const type = (text: string): void => press({ kind: 'text', text }, ENTER)
  /** Lets what a key started finish: the commands answer a moment later. */
  const settle = async (): Promise<void> => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve() }
  return { terminal, menu, fake, acted, ran, press, type, settle, stopped: () => stopped }
}

const BLOCK = [
  '',
  'Use the arrow keys and press Enter, or type a command:',
  '> code     show a new pairing code',
  '  sign-in  sign this computer in to PerkOS Cloud from your phone (optional)',
  '  status   PerkOS, Claude Code, Codex, Grok, DeepSeek Harness, Gemini CLI',
  '  connect  let agents here use a subscription',
  '  help     every command',
]

describe('the console where the arrow keys choose', () => {
  it('starts with the pairing block and the menu under it, the first row marked, and asks PerkOS for nothing', () => {
    const { terminal, fake } = start()
    expect(terminal.visible()).toEqual([
      '',
      'PerkOS Runtime is running. Open it on your phone or another computer:',
      '  http://192.168.1.20:3170',
      'Pairing code: 042918  (works once, for 10 minutes)',
      'Data: /Users/sam/.perkos-agent/data',
      ...BLOCK,
    ])
    expect(fake.calls).toEqual([])
  })

  it('words the sign-in row as the owner wrote it where the terminal can draw a QR code', () => {
    const { terminal } = start({ colors: 256 })
    expect(terminal.visible()).toContain('  sign-in  show a QR code to sign in to PerkOS Cloud with your phone (optional)')
  })

  it('says who is signed in and offers sign-out, never first, when someone is', () => {
    const { terminal } = start({ account: WALLET })
    expect(terminal.visible().slice(5)).toEqual([
      'Signed in to PerkOS Cloud as 7xKXtg…gAsU (Solana wallet).',
      '',
      'Use the arrow keys and press Enter, or type a command:',
      '> code      show a new pairing code',
      '  status    PerkOS, Claude Code, Codex, Grok, DeepSeek Harness, Gemini CLI',
      '  connect   let agents here use a subscription',
      '  sign-out  sign this computer out of PerkOS Cloud',
      '  help      every command',
    ])
  })

  it('moves the mark with the arrows', () => {
    const { terminal, press } = start()
    press(DOWN, DOWN)
    expect(terminal.visible().filter(line => line.startsWith('>'))).toEqual(['> status   PerkOS, Claude Code, Codex, Grok, DeepSeek Harness, Gemini CLI'])
    press(UP, UP, UP)
    expect(terminal.visible().filter(line => line.startsWith('>'))).toEqual(['> help     every command'])
  })

  it('on Enter at the start shows a new pairing code, as an empty line always did, and leaves the command as if typed', async () => {
    const { terminal, press, settle, fake } = start()
    press(ENTER)
    await settle()
    expect(terminal.all().slice(5)).toEqual([
      '> code',
      '',
      'PerkOS Runtime is running. Open it on your phone or another computer:',
      '  http://192.168.1.20:3170',
      'Pairing code: 042919  (works once, for 10 minutes)',
      'Data: /Users/sam/.perkos-agent/data',
      ...BLOCK,
    ])
    expect(fake.calls).toEqual([])
  })

  it('runs a chosen row the way the typed word runs: status says first whether this computer is signed in to PerkOS Cloud', async () => {
    const chosen = start()
    chosen.press(DOWN, DOWN, ENTER)
    await chosen.settle()
    const typed = start()
    typed.type('status')
    await typed.settle()
    expect(chosen.terminal.all()).toEqual(typed.terminal.all())
    expect(chosen.terminal.all().slice(5, 9)).toEqual([
      '> status',
      'PerkOS Cloud: not signed in (optional). Type sign-in to sign in.',
      'claude-code (Claude Code): installed, signed in, not connected',
      'codex (Codex): not installed, not signed in, not connected',
    ])
    // Read from this computer: the service is not asked.
    expect(chosen.fake.calls).toEqual([])
  })

  it('shows what is typed on the last line, with no row marked, and prints the console\'s own answer to a word it does not know', async () => {
    const { terminal, press, settle } = start()
    press({ kind: 'text', text: 'he' }, { kind: 'text', text: 'llo' })
    expect(terminal.visible().at(-1)).toBe('  hello')
    expect(terminal.visible().some(line => line.startsWith('>'))).toBe(false)
    press(ENTER)
    await settle()
    expect(terminal.all().slice(5, 7)).toEqual(['> hello', 'Unknown command "hello". Type help for the list.'])
    expect(terminal.visible().slice(-6)).toEqual(BLOCK.slice(1))
  })

  it('opens the subscriptions for connect with back marked, goes back on Enter, and connects the one chosen', async () => {
    const { terminal, press, settle, acted } = start()
    press(DOWN, DOWN, DOWN, ENTER)
    await settle()
    expect(terminal.visible().slice(5)).toEqual([
      '',
      'Connect which subscription?',
      '> back         the list of commands',
      '  claude-code  Claude Code: installed, signed in, not connected',
      '  codex        Codex: not installed, not signed in, not connected',
    ])
    press(ENTER)
    expect(terminal.visible().slice(5)).toEqual(BLOCK)
    expect(acted).toEqual([])
    press(DOWN, DOWN, DOWN, ENTER)
    await settle()
    press(DOWN, ENTER)
    await settle()
    expect(acted).toEqual(['claude-code connect'])
    expect(terminal.all()).toContain('> connect claude-code')
    // The commands are back under what it printed, the first one marked.
    expect(terminal.visible().slice(-6)).toEqual(BLOCK.slice(1))
  })

  it('asks before signing out: the list opens with back marked, and Enter there signs nobody out', async () => {
    const { terminal, press, settle, fake } = start({ account: WALLET })
    press(DOWN, DOWN, DOWN, ENTER)
    expect(terminal.visible().slice(-3)).toEqual([
      'Sign this computer out of PerkOS Cloud?',
      '> back      the list of commands',
      '  sign-out  yes, sign out',
    ])
    press(ENTER)
    await settle()
    expect(fake.calls).toEqual([])
    press(DOWN, DOWN, DOWN, ENTER, DOWN, ENTER)
    await settle()
    expect(fake.calls).toContain('signOut')
    expect(terminal.all()).toContain('> sign-out')
    // Signed out: the rows offer sign-in again, and the mark is on the first row.
    expect(terminal.visible().slice(-6)).toEqual(BLOCK.slice(1))
  })

  it('folds the menu to one line while a code waits, so the whole QR code, its code and the line stay in a window of 24 rows', async () => {
    const { terminal, press, settle, fake } = start({ colors: 256 })
    press(DOWN, ENTER)
    await settle()
    expect(fake.calls).toContain('signInWithCode')
    const seen = terminal.visible()
    expect(seen.at(-1)).toBe('Waiting for your phone. Type cancel to stop.')
    expect(seen.at(-2)).toBe('Approve only if the page shows this code:  KDWP-RTXN')
    // The picture's 17 rows are all in the window, with the computer's name above them.
    expect(seen).toContain('  Mac mini')
    expect(seen.filter(line => line.includes('█') || line.includes('▀') || line.includes('▄')).length).toBeGreaterThanOrEqual(15)
    // Folded, the arrows and Enter by itself do nothing.
    press(DOWN, ENTER)
    await settle()
    expect(terminal.visible()).toEqual(seen)
    expect(fake.calls.filter(call => call === 'signInWithCode')).toHaveLength(1)
  })

  it('takes cancel typed while a code waits, and shows the commands again', async () => {
    const { terminal, press, type, settle, fake } = start()
    press(DOWN, ENTER)
    await settle()
    type('cancel')
    await settle()
    expect(fake.calls).toContain('cancel')
    expect(terminal.all()).toContain('The sign-in was cancelled.')
    expect(terminal.visible().slice(-6)).toEqual(BLOCK.slice(1))
  })

  it('offers yes and no when a wallet approved, with neither marked: Enter by itself answers nothing', async () => {
    const { terminal, press, settle, fake } = start()
    press(DOWN, ENTER)
    await settle()
    fake.approve()
    await settle()
    expect(terminal.visible().slice(-4)).toEqual([
      '',
      'Is that your wallet? Use the arrow keys and press Enter, or type yes or no:',
      '  no   it is not my wallet: do not sign this computer in',
      '  yes  it is my wallet: sign this computer in',
    ])
    expect(terminal.all()).toContain('  7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU  (Solana wallet)')
    press(ENTER, ENTER)
    await settle()
    expect(fake.calls.filter(call => call.startsWith('answer'))).toEqual([])
    expect(fake.account.get()).toBeUndefined()
  })

  it('signs in when yes is chosen with the arrows, and then offers the signed-in rows with the first marked', async () => {
    const { terminal, press, settle, fake } = start()
    press(DOWN, ENTER)
    await settle()
    fake.approve()
    await settle()
    press(DOWN, DOWN, ENTER)
    await settle()
    expect(fake.calls).toContain('answer yes')
    expect(terminal.all()).toContain('> yes')
    expect(terminal.all()).toContain('Signed in to PerkOS Cloud as 7xKXtg…gAsU (Solana wallet).')
    expect(terminal.visible().slice(-5)).toEqual([
      '> code      show a new pairing code',
      '  status    PerkOS, Claude Code, Codex, Grok, DeepSeek Harness, Gemini CLI',
      '  connect   let agents here use a subscription',
      '  sign-out  sign this computer out of PerkOS Cloud',
      '  help      every command',
    ])
  })

  it('takes the two answers down as soon as one is given, while the service is still finishing', async () => {
    const { terminal, press, settle, fake } = start()
    fake.slowly()
    press(DOWN, ENTER)
    await settle()
    fake.approve()
    await settle()
    press(DOWN, DOWN, ENTER)
    await settle()
    expect(fake.calls).toContain('answer yes')
    expect(fake.account.get()).toBeUndefined()
    expect(terminal.visible().slice(-6)).toEqual(BLOCK.slice(1))
    fake.finish()
    await settle()
    expect(terminal.visible().at(-2)).toBe('  sign-out  sign this computer out of PerkOS Cloud')
  })

  it('draws the QR code for a window one row shorter than it is, the row the folded menu takes: where that row is missing it gives the page and the code in words', async () => {
    // 21 rows hold the picture, the code's line, the folded menu and the typed line.
    const fits = start({ colors: 256, rows: 21 })
    fits.press(DOWN, ENTER)
    await fits.settle()
    const seen = fits.terminal.visible()
    expect(seen.filter(line => /[█▀▄]/.test(line)).length).toBeGreaterThanOrEqual(15)
    expect(seen.slice(-2)).toEqual(['Approve only if the page shows this code:  KDWP-RTXN', 'Waiting for your phone. Type cancel to stop.'])
    // 20 rows held the picture before the menu took a row: now it would lose its top, so none is drawn.
    const short = start({ colors: 256, rows: 20 })
    short.press(DOWN, ENTER)
    await short.settle()
    expect(short.terminal.all().some(line => /[█▀▄]/.test(line))).toBe(false)
    expect(short.terminal.all()).toContain('     KDWP-RTXN')
  })

  it('marks no on the first arrow, whichever it is', async () => {
    for (const arrow of [UP, DOWN]) {
      const { terminal, press, settle, fake } = start()
      press(DOWN, ENTER)
      await settle()
      fake.approve()
      await settle()
      press(arrow)
      expect(terminal.visible().slice(-2)).toEqual(['> no   it is not my wallet: do not sign this computer in', '  yes  it is my wallet: sign this computer in'])
    }
  })

  it('takes the two answers down as soon as cancel is typed at the question, while its session is still being ended', async () => {
    const { terminal, type, press, settle, fake } = start()
    fake.slowly()
    press(DOWN, ENTER)
    await settle()
    fake.approve()
    await settle()
    type('cancel')
    await settle()
    expect(fake.calls).toContain('cancel')
    expect(terminal.visible().slice(-6)).toEqual(BLOCK.slice(1))
  })

  it('makes keys wait while the subscriptions are read for connect: the next Enter runs no other row, and Ctrl+C still stops', async () => {
    let read = (): void => undefined
    const reading = new Promise<void>(resolve => { read = resolve })
    const { terminal, press, settle, stopped } = start({ reading })
    press(DOWN, DOWN, DOWN, ENTER)
    await settle()
    press(ENTER, DOWN, ENTER)
    await settle()
    // No command ran: none was left on the screen as typed, and the pairing code is the first one.
    expect(terminal.all()).not.toContain('> code')
    expect(terminal.all().filter(line => line.startsWith('Pairing code'))).toEqual(['Pairing code: 042918  (works once, for 10 minutes)'])
    read()
    await settle()
    expect(terminal.visible().slice(-4, -3)).toEqual(['Connect which subscription?'])
    expect(terminal.visible().filter(line => line.startsWith('>'))).toEqual(['> back         the list of commands'])
    const waiting = start({ reading: new Promise<void>(() => undefined) })
    waiting.press(DOWN, DOWN, DOWN, ENTER)
    await waiting.settle()
    waiting.press(STOP)
    expect(waiting.stopped()).toBe(1)
    expect(stopped()).toBe(0)
  })

  it('does not open the connect list over a sign-in that began to wait while the subscriptions were read', async () => {
    let read = (): void => undefined
    const reading = new Promise<void>(resolve => { read = resolve })
    const { terminal, menu, press, settle } = start({ reading })
    press(DOWN, DOWN, DOWN, ENTER)
    await settle()
    // A code began to wait meanwhile, as the console hears it from its own sign-in.
    menu.stage('code')
    read()
    await settle()
    expect(terminal.visible().at(-1)).toBe('Waiting for your phone. Type cancel to stop.')
  })

  it('does not sign in when no is chosen, which the first arrow marks, or when no is typed', async () => {
    for (const answer of ['arrows', 'typed'] as const) {
      const { terminal, press, type, settle, fake } = start()
      press(DOWN, ENTER)
      await settle()
      fake.approve()
      await settle()
      if (answer === 'arrows') press(DOWN, ENTER)
      else type('no')
      await settle()
      expect(fake.calls).toContain('answer no')
      expect(fake.account.get()).toBeUndefined()
      expect(terminal.visible().slice(-6)).toEqual(BLOCK.slice(1))
    }
  })

  it('prints a line that arrives by itself above the menu, keeps what is typed, and cleans what another program wrote', () => {
    const { terminal, menu, press } = start()
    press({ kind: 'text', text: 'sta' })
    menu.say([`This computer was signed out${String.fromCharCode(27)}[2J of PerkOS: its session ended. Type sign-in to sign in again.`])
    const seen = terminal.visible()
    expect(seen.slice(5, 7)).toEqual(['This computer was signed out [2J of PerkOS: its session ended. Type sign-in to', 'sign in again.'])
    expect(seen.at(-1)).toBe('  sta')
    expect(seen.slice(-6, -1)).toEqual(BLOCK.slice(2).map(line => line.replace(/^> /, '  ')))
  })

  it('stops on Ctrl+C at the start, with letters typed, in a second list, while a code waits and while a wallet is asked, and takes no key after', async () => {
    const states: Array<(at: ReturnType<typeof start>) => Promise<void>> = [
      async () => undefined,
      async at => at.press({ kind: 'text', text: 'abc' }),
      async at => { at.press(DOWN, DOWN, DOWN, ENTER); await at.settle() },
      async at => { at.press(DOWN, ENTER); await at.settle() },
      async at => { at.press(DOWN, ENTER); await at.settle(); at.fake.approve(); await at.settle() },
    ]
    for (const reach of states) {
      const at = start()
      await reach(at)
      at.press(STOP)
      expect(at.stopped()).toBe(1)
      const seen = at.terminal.all()
      at.press(DOWN, ENTER, STOP)
      await at.settle()
      expect(at.stopped()).toBe(1)
      expect(at.terminal.all()).toEqual(seen)
    }
  })

  it('redraws for a window made narrower, and leaves the screen clean when it is closed', () => {
    const { terminal, menu } = start()
    terminal.resize(40, 24)
    menu.resized()
    for (const line of terminal.visible().slice(-6)) expect(line.length).toBeLessThan(40)
    menu.close()
    expect(terminal.visible().at(-1)).toBe('Data: /Users/sam/.perkos-agent/data')
    // What is said after the menu is gone is printed as it is: the program says that it stops.
    menu.say(['Stopping PerkOS Runtime...'])
    expect(terminal.visible().slice(-2)).toEqual(['Data: /Users/sam/.perkos-agent/data', 'Stopping PerkOS Runtime...'])
  })

  it('tells the entry file when a command began and ended, for its sign-out flag', async () => {
    const { press, settle, ran } = start({ account: WALLET })
    press(DOWN, DOWN, DOWN, ENTER, DOWN, ENTER)
    await settle()
    expect(ran).toEqual(['sign-out began', 'sign-out ended'])
  })
})

describe('the rows and what they run', () => {
  it('offers only what the console takes: every row that runs a line runs a command, and its word stands in help', () => {
    const rows = [...menuRows(false, true), ...menuRows(true, false), ...connectRows([sub('codex', 'Codex')]), ...signOutRows(), ...answerRows()]
    for (const row of rows) {
      if (row.line === undefined) continue
      expect(parseCommand(row.line).name, row.line).not.toBe('error')
      const word = row.line.split(' ')[0] ?? ''
      // The word stands in help's first column, alone or beside another ("yes, no").
      expect(HELP.some(line => line.slice(0, 21).split(/[ ,]+/).includes(word)), word).toBe(true)
    }
    // The rows that run nothing by themselves open a list or go back.
    for (const row of rows) if (row.line === undefined) expect(row.opens !== undefined || row.back === true, row.word).toBe(true)
  })

  it('keeps a new pairing code first and sign-out behind a second list, signed in or not', () => {
    for (const rows of [menuRows(false, true), menuRows(true, true)]) {
      expect(rows[0]).toMatchObject({ word: 'code', line: 'code' })
      expect(rows.find(row => row.word === 'sign-out')?.line).toBeUndefined()
    }
    expect(signOutRows()[0]?.back).toBe(true)
    expect(connectRows([])[0]?.back).toBe(true)
    expect(answerRows().map(row => row.word)).toEqual(['no', 'yes'])
  })

  it('takes code as a typed word for a new pairing code, by itself', () => {
    expect(parseCommand('code')).toEqual({ name: 'code' })
    expect(parseCommand('CODE')).toEqual({ name: 'code' })
    expect(parseCommand('code now').name).toBe('error')
  })

  it('cleans a subscription\'s id and label before they are a row', () => {
    const [, row] = connectRows([sub(`co${String.fromCharCode(27)}dex`, `Co${String.fromCharCode(7)}dex`)])
    expect(row).toMatchObject({ word: 'co dex', does: 'Co dex: installed, signed in, not connected' })
  })

  it('cleans what a vendor\'s own program said before it is printed: a status and a test result move no cursor', () => {
    const bad = `Co${String.fromCharCode(27)}[2Jdex`
    const status = sub('codex', bad, { installed: true, signedIn: false, login: `codex${String.fromCharCode(7)} login`, tested: { ok: false, text: `spawn failed ${String.fromCharCode(27)}[H boo` } })
    for (const line of [statusLine(status), testLine(status)]) expect(line).not.toMatch(/[\u0000-\u001f]/)
    expect(testLine(status)).toBe('Co [2Jdex: test failed. spawn failed [H boo')
  })

  it('says in one line whether this computer is signed in to PerkOS Cloud, and status says it first', async () => {
    expect(cloudLine(undefined)).toBe('PerkOS Cloud: not signed in (optional). Type sign-in to sign in.')
    expect(cloudLine(WALLET)).toBe('PerkOS Cloud: signed in as 7xKXtg…gAsU (Solana wallet).')
    const lines: string[] = []
    const runtimes: ConsoleRuntimes = { statuses: async () => [sub('codex', 'Codex')], act: async () => undefined }
    await runCommand(parseCommand('status'), runtimes, line => lines.push(line), fakeAccount(WALLET).account)
    expect(lines).toEqual(['PerkOS Cloud: signed in as 7xKXtg…gAsU (Solana wallet).', 'codex (Codex): installed, signed in, not connected'])
    // With an account that cannot be read from this computer, the status is asked for.
    const asked = fakeAccount()
    const { get: _local, ...remote } = asked.account
    lines.length = 0
    await runCommand(parseCommand('status'), runtimes, line => lines.push(line), remote)
    expect(lines[0]).toBe('PerkOS Cloud: not signed in (optional). Type sign-in to sign in.')
    expect(asked.calls).toEqual(['status'])
  })
})
