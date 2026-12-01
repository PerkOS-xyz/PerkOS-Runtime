import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, sep } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Bot } from '../src/shared/contract'
import type { RuntimeChunk } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { gitExclude } from '../src/main/core/git'
import { WorkFolder } from '../src/main/core/work-folder'
import { withTaskStep } from '../src/main/core/run-temp'
import * as subscriptions from '../src/main/plugins/runtime-subscriptions'
import { installSteps } from '../src/main/plugins/runtime-subscriptions'
import { usageLimit } from '../src/shared/runtime-exits'
import { CLAUDE_CODE, CODEX, GROK, readLogin, type Vendor } from '../src/main/plugins/runtime-subscriptions/vendors'

// These tests start real processes (stand-in CLIs) and whole cores: a busy machine needs more than five seconds.
vi.setConfig({ testTimeout: 20_000 })

let dir: string
let bin: string
const PATH = process.env['PATH']

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-agent-cli-'))
  bin = join(dir, 'bin')
  process.env['PATH'] = `${bin}${delimiter}${PATH ?? ''}`
})

afterEach(() => {
  process.env['PATH'] = PATH
  const data = realpathSync(dir)
  rmSync(join(dirname(data), `${basename(data)}-worktrees`), { recursive: true, force: true })
  // A stand-in CLI may still be writing its .args/.stdin files while the directory goes away (ENOTEMPTY): retry.
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

/** A stand-in CLI on PATH: a shell script that records its arguments and stdin. */
function fakeCli(name: string, script: string, help = "Usage: test CLI"): void {
  const file = join(bin, name)
  mkdirSync(bin, { recursive: true })
  writeFileSync(file, `#!/bin/sh\nif [ "$1" = "--help" ]; then echo "${help}"; exit 0; fi\nif [ "$4" = "--output-format" ] && [ "$5" = "json" ]; then echo "{\\\"modelUsage\\\":{\\\"claude-$3-test\\\":{}}}"; exit 0; fi\nprintf '%s\\n' "$@" >> "${dir}/${name}.args"\n${script}\n`)
  chmodSync(file, 0o755)
}

const as = (vendor: Vendor, binary: string): Vendor => ({ ...vendor, binary })

/**
 * The core with these subscriptions. Unless `connected` says otherwise, the person already connected all of them,
 * as on a computer where they chose Connect.
 */
async function core(vendors: Vendor[], openUrl?: (url: string) => void, connected: string[] | null = vendors.map(vendor => vendor.id)): Promise<Context> {
  if (connected !== null && !existsSync(join(dir, 'subscriptions.json'))) writeFileSync(join(dir, 'subscriptions.json'), JSON.stringify({ connected }))
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(subscriptions, { dataDir: dir, vendors, ...(openUrl === undefined ? {} : { openUrl }) })
  return ctx
}

const bot: Bot = { id: 'b1', name: 'Scout', role: 'researcher', runtime: 'claude-code', model: '', instructions: 'Be brief.', createdAt: 0 }

it.each([true, false])('reuses a signedIn=%s account for ten idle minutes and checks on demand', async signedIn => {
  fakeCli('idle-account', 'exit 0')
  const account = vi.fn().mockResolvedValue({ signedIn, detail: '', models: [], defaultModel: '' })
  const ctx = await core([{ ...CLAUDE_CODE, binary: 'idle-account', account }])
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now')
  try {
    await ctx.runtimes.refresh()
    const initial = account.mock.calls.length
    for (let elapsed = 15_000; elapsed <= 600_000; elapsed += 15_000) {
      clock.mockReturnValue(now + elapsed)
      await ctx.runtimes.refresh()
    }
    expect(account).toHaveBeenCalledTimes(initial)
    await ctx.runtimes.refresh(undefined, true)
    expect(account).toHaveBeenCalledTimes(initial + 1)
    clock.mockReturnValue(now + 26 * 60_000)
    await ctx.runtimes.refresh()
    expect(account).toHaveBeenCalledTimes(initial + 2)
  } finally {
    clock.mockRestore()
    await ctx.fiber.dispose()
  }
})

it('reads a terminal sign-out when models request fresh statuses', async () => {
  fakeCli('terminal-account', 'exit 0')
  const account = vi.fn().mockResolvedValue({ signedIn: true, detail: '', models: [], defaultModel: '' })
  const ctx = await core([{ ...CLAUDE_CODE, binary: 'terminal-account', account }])
  try {
    await ctx.runtimes.refresh()
    account.mockResolvedValue({ signedIn: false, detail: '', models: [], defaultModel: '' })
    expect((await ctx.runtimes.statuses())[0]?.cli?.signedIn).toBe(true)
    expect((await ctx.runtimes.statuses(true))[0]?.cli?.signedIn).toBe(false)
  } finally { await ctx.fiber.dispose() }
})

it('checks every fifteen minutes and polls quickly only during a requested login', async () => {
  fakeCli('waiting-account', `
if [ "$1" = "--version" ]; then echo '2.1.0'; exit 0; fi
sleep 30`)
  const account = vi.fn().mockResolvedValue({ signedIn: false, detail: '', models: [], defaultModel: '' })
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const ctx = await core([{ ...CLAUDE_CODE, binary: 'waiting-account', account }])
  try {
    await ctx.runtimes.refresh()
    const initial = account.mock.calls.length
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(account).toHaveBeenCalledTimes(initial)
    await ctx.runtimes.refresh(undefined, true)
    expect(account).toHaveBeenCalledTimes(initial + 1)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(account).toHaveBeenCalledTimes(initial + 1)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(account).toHaveBeenCalledTimes(initial + 2)
    await ctx.runtimes.act('claude-code', 'login')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(account).toHaveBeenCalledTimes(initial + 3)
    await ctx.runtimes.act('claude-code', 'cancel')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(account).toHaveBeenCalledTimes(initial + 3)
  } finally {
    await ctx.fiber.dispose()
    vi.useRealTimers()
  }
})

it('does not retry an account probe that finishes after disposal', async () => {
  fakeCli('closing-account', 'exit 0')
  const signedIn = { signedIn: true, detail: '', models: [], defaultModel: '' }
  let resolveProbe!: (account: typeof signedIn) => void
  const pending = new Promise<typeof signedIn>(resolve => { resolveProbe = resolve })
  const account = vi.fn().mockResolvedValue(signedIn)
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
  const ctx = await core([{ ...CLAUDE_CODE, binary: 'closing-account', account }])
  try {
    await ctx.runtimes.refresh()
    account.mockReturnValueOnce(pending)
    await vi.advanceTimersByTimeAsync(15 * 60_000)
    expect(account).toHaveBeenCalledTimes(2)
    await ctx.fiber.dispose()
    resolveProbe({ ...signedIn, signedIn: false })
    await vi.advanceTimersByTimeAsync(4_000)
    expect(account).toHaveBeenCalledTimes(2)
  } finally {
    await ctx.fiber.dispose()
    vi.useRealTimers()
  }
})

async function answer(ctx: Context, id: string, model = ''): Promise<string> {
  let text = ''
  const chunks: AsyncIterable<RuntimeChunk> = ctx.runtimes.get(id)?.chat({
    bot, model, signal: new AbortController().signal,
    messages: [{ role: 'user', content: 'hi', at: 0 }, { role: 'assistant', content: 'hello', at: 1 }, { role: 'user', content: '-what next?', at: 2 }],
  }) ?? (async function* () {})()
  for await (const chunk of chunks) if (chunk.type === 'text') text += chunk.delta
  return text
}

it.each(['transient', 'signed-out', 'failed'] as const)('confirms account changes and preserves failed readings: %s', async kind => {
  fakeCli('account-probe', `cat >/dev/null
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Reviewed"}]}}'`)
  const signedIn = { signedIn: true, detail: 'Signed in', models: ['sonnet'], defaultModel: 'sonnet' }
  const signedOut = { ...signedIn, signedIn: false }
  const account = vi.fn().mockResolvedValue(signedIn)
  const ctx = await core([{ ...CLAUDE_CODE, binary: 'account-probe', account }])
  try {
    const runtime = ctx.runtimes.get('claude-code')!
    expect((await runtime.status()).state).toBe('ready')
    const before = account.mock.calls.length
    if (kind === 'failed') account.mockRejectedValue(new Error('timeout'))
    else if (kind === 'signed-out') account.mockResolvedValue(signedOut)
    else account.mockResolvedValueOnce(signedOut).mockResolvedValue(signedIn)
    await runtime.act?.('check')
    const statuses = await Promise.all([runtime.status(), runtime.status()])
    expect(statuses.map(status => status.state)).toEqual(kind === 'signed-out' ? ['needs-setup', 'needs-setup'] : ['ready', 'ready'])
    expect(account.mock.calls.length - before).toBe(kind === 'signed-out' ? 3 : kind === 'transient' ? 2 : 1)
    if (kind !== 'signed-out') {
      let text = ''
      for await (const chunk of runtime.chat({ bot, model: 'sonnet', reviewOnly: true, messages: [{ role: 'user', content: 'Review', at: 0 }], signal: new AbortController().signal })) {
        if (chunk.type === 'text') text += chunk.delta
      }
      expect(text).toBe('Reviewed')
    }
  } finally { await ctx.fiber.dispose() }
})

it('rejects malformed Claude account output as a failed reading', async () => {
  fakeCli('bad-account', `echo 'not JSON'`)
  await expect(CLAUDE_CODE.account(join(bin, 'bad-account'))).rejects.toThrow()
})

describe('subscriptions through the person\'s own CLI', () => {
  it('uses a signed-in Claude Code with no tools, the agent\'s instructions, and the prompt on stdin', async () => {
    fakeCli('fake-claude', `
if [ "$1" = "auth" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro","email":"someone@example.com"}'; exit 0; fi
cat > "${dir}/fake-claude.stdin"
echo '{"type":"system","subtype":"init"}'
echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi "}}}'
echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"there"}}}'
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Hi there"}]}}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"Hi there"}'`)
    const ctx = await core([as(CLAUDE_CODE, 'fake-claude')])
    const status = await ctx.runtimes.get('claude-code')?.status()
    expect(status).toMatchObject({ state: 'ready', subscription: true, local: false, defaultModel: 'sonnet' })
    expect(status?.detail).toContain('Signed in with Claude Pro.')
    expect(JSON.stringify(status)).not.toContain('someone@example.com')

    expect(await answer(ctx, 'claude-code', 'haiku')).toBe('Hi there')
    const args = readFileSync(join(dir, 'fake-claude.args'), 'utf8').split('\n')
    expect(args).toEqual(expect.arrayContaining(['-p', '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--system-prompt=Be brief.', '--model', 'haiku']))
    expect(readFileSync(join(dir, 'fake-claude.stdin'), 'utf8')).toBe('The conversation so far:\n\nPerson: hi\n\nScout: hello\n\nThe person now says:\n\n-what next?')
    await ctx.fiber.dispose()
  })

  it('reads Codex answers and asks a signed-out vendor to sign in', async () => {
    fakeCli('fake-codex', `
if [ "$1" = "login" ]; then echo "Logged in using ChatGPT"; exit 0; fi
echo '{"type":"thread.started"}'
echo '{"type":"error","message":"Reconnecting... 2/5 (unexpected status 503 Service Unavailable)"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"From Codex"}}'
echo '{"type":"turn.completed","usage":{}}'`)
    fakeCli('fake-grok', `echo "You are not authenticated."; echo "Default model: grok-4.6"; echo "  * grok-4.6 (default)"`)
    const ctx = await core([as(CODEX, 'fake-codex'), as(GROK, 'fake-grok')])
    expect((await ctx.runtimes.get('codex')?.status())?.detail).toContain('Signed in with ChatGPT.')
    expect(await answer(ctx, 'codex')).toBe('From Codex')
    expect(readFileSync(join(dir, 'fake-codex.args'), 'utf8').split('\n')).toEqual(expect.arrayContaining([
      'exec', '--json', '--ignore-user-config', '--ignore-rules',
      '-c', 'features.apps=false',
      '-c', 'features.plugins=false',
      '-c', 'features.browser_use=false',
      '-c', 'features.browser_use_external=false',
      '-c', 'features.in_app_browser=false',
      '-c', 'features.computer_use=false',
      '-c', 'features.hooks=false',
      '-c', 'features.remote_plugin=false',
      '-c', 'features.skill_mcp_dependency_install=false',
      'default_permissions="perkos-data"', 'permissions.perkos-data.extends=":read-only"', '-',
    ]))

    const grok = await ctx.runtimes.get('grok')?.status()
    expect(grok?.state).toBe('needs-setup')
    expect(grok?.actions.map(action => action.id)).toEqual(['login', 'check'])
    await ctx.fiber.dispose()
  })

  it('passes on the vendor\'s own error, and links to the installer when the CLI is missing', async () => {
    fakeCli('fake-grok', `
if [ "$1" = "models" ]; then echo "Default model: grok-4.6"; echo "  * grok-4.6 (default)"; echo "  - grok-4.5"; exit 0; fi
echo '{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["Not signed in. Run grok login."]}'`)
    const ctx = await core([as(GROK, 'fake-grok'), as(CLAUDE_CODE, 'perkos-missing-claude')])
    const grok = await ctx.runtimes.get('grok')?.status()
    expect(grok).toMatchObject({ state: 'ready', models: ['grok-4.6', 'grok-4.5'], defaultModel: 'grok-4.6' })
    // The CLI reads signed in, but the vendor refuses: the person reads why, and the card asks to sign in again.
    await expect(answer(ctx, 'grok')).rejects.toThrow(/Grok on .+ is signed out: its sign-in was revoked or expired/)
    expect(readFileSync(join(dir, 'fake-grok.args'), 'utf8')).toContain('--single=The conversation so far:')
    const lapsed = await ctx.runtimes.get('grok')?.status()
    expect(lapsed?.state).toBe('needs-setup')
    expect(lapsed?.actions.map(action => action.id)).toEqual(['login', 'test'])

    const missing = await ctx.runtimes.get('claude-code')?.status()
    expect(missing?.state).toBe('unavailable')
    expect(missing?.actions.find(action => action.id === 'get')?.href).toBe('https://docs.claude.com/en/docs/claude-code/setup')
    expect(missing?.steps?.[0]?.command).toBe(process.platform === 'win32' ? 'irm https://claude.ai/install.ps1 | iex' : 'curl -fsSL https://claude.ai/install.sh | bash')
    await ctx.fiber.dispose()
  })

  it('asks to sign in again when Claude Code\'s sign-in was revoked, and goes back to ready once it answers', async () => {
    fakeCli('fake-claude', `
if [ "$1" = "auth" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}'; exit 0; fi
if [ -f "${dir}/signed-in-again" ]; then
  echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}}'
  echo '{"type":"result","subtype":"success","is_error":false,"result":"OK"}'
  exit 0
fi
echo '{"type":"result","subtype":"success","is_error":true,"result":"Failed to authenticate. API Error: 401 {\\"type\\":\\"error\\",\\"error\\":{\\"type\\":\\"authentication_error\\",\\"message\\":\\"OAuth access token has been revoked.\\"}}"}'`)
    const account = vi.fn(CLAUDE_CODE.account)
    const ctx = await core([{ ...as(CLAUDE_CODE, 'fake-claude'), account }])
    expect((await ctx.runtimes.get('claude-code')?.status())?.state).toBe('ready')
    expect(account).toHaveBeenCalledOnce()
    await expect(answer(ctx, 'claude-code')).rejects.toThrow(/Claude Code on .+ is signed out/)
    expect(account).toHaveBeenCalledTimes(2)
    const lapsed = await ctx.runtimes.get('claude-code')?.status()
    expect(lapsed?.state).toBe('needs-setup')
    expect(lapsed?.detail).toContain('revoked or expired')
    expect(lapsed?.actions[0]).toMatchObject({ id: 'login', primary: true })
    expect(lapsed?.detail).not.toContain('{')
    writeFileSync(join(dir, 'signed-in-again'), '')
    expect(await answer(ctx, 'claude-code')).toBe('OK')
    expect((await ctx.runtimes.get('claude-code')?.status())?.state).toBe('ready')
    await ctx.fiber.dispose()
  })

  it('rests a subscription whose vendor says its usage limit was reached, says until when, asks it nothing meanwhile, and is ready again by itself', async () => {
    fakeCli('limited-claude', `
if [ "$1" = "auth" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}'; exit 0; fi
if [ "$1" = "--version" ]; then echo '2.1.0'; exit 0; fi
echo run >> "${dir}/limited-claude.runs"
if [ -f "${dir}/limit-over" ]; then
  echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}}'
  echo '{"type":"result","subtype":"success","is_error":false,"result":"OK"}'
  exit 0
fi
echo '{"type":"result","subtype":"success","is_error":true,"result":"5-hour limit reached. Try again in 1 second."}'`)
    const ctx = await core([as(CLAUDE_CODE, 'limited-claude')])
    const runs = (): number => (existsSync(join(dir, 'limited-claude.runs')) ? readFileSync(join(dir, 'limited-claude.runs'), 'utf8').trim().split('\n').length : 0)
    expect((await ctx.runtimes.get('claude-code')?.status())?.state).toBe('ready')
    await expect(answer(ctx, 'claude-code')).rejects.toThrow(/Claude Code on .+ reached its plan's usage limit\. Agents on it rest until .+ and go on by themselves then\./)
    expect(runs()).toBe(1)
    // Not ready while it rests: work that would start on it waits, and the reason is in sight.
    const resting = await ctx.runtimes.get('claude-code')?.status()
    expect(resting?.state).toBe('busy')
    expect(resting?.detail).toMatch(/reached its plan's usage limit/)
    expect(resting?.cooling).toMatchObject([{ label: 'Claude Code', reason: 'usage limit reached' }])
    // Asked again meanwhile, the vendor's program is not started: it would only fail again.
    await expect(answer(ctx, 'claude-code')).rejects.toThrow(/usage limit/)
    expect(runs()).toBe(1)
    // The time the vendor named is over: ready again, with nobody doing anything.
    writeFileSync(join(dir, 'limit-over'), '')
    await new Promise(resolve => setTimeout(resolve, 1100))
    expect((await ctx.runtimes.get('claude-code')?.status())?.state).toBe('ready')
    expect(await answer(ctx, 'claude-code')).toBe('OK')
    await ctx.fiber.dispose()
  })

  it('lets the person ask the vendor again with Test connection while a subscription rests, and rests it again if the vendor still says no', async () => {
    fakeCli('limited-codex-like', `
if [ "$1" = "auth" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}'; exit 0; fi
if [ "$1" = "--version" ]; then echo '2.1.0'; exit 0; fi
echo run >> "${dir}/limited-codex-like.runs"
echo '{"type":"result","subtype":"success","is_error":true,"result":"You have hit your usage limit."}'`)
    const ctx = await core([as(CLAUDE_CODE, 'limited-codex-like')])
    const runs = (): number => readFileSync(join(dir, 'limited-codex-like.runs'), 'utf8').trim().split('\n').length
    // The vendor did not say until when: it rests for the usual time, and the sentence says so.
    await expect(answer(ctx, 'claude-code')).rejects.toThrow(/did not say until when\. Agents on it rest and try again at /)
    expect(runs()).toBe(1)
    await ctx.runtimes.get('claude-code')?.act?.('test')
    expect(runs()).toBe(2)
    const after = await ctx.runtimes.get('claude-code')?.status()
    expect(after?.state).toBe('busy')
    await ctx.fiber.dispose()
  })

  it('reads a usage limit in the vendors\' own words, and when it is over where they say', () => {
    const now = new Date(2026, 10, 14, 15, 0, 0).getTime()
    const at = (hour: number, minute = 0, day = 14): number => new Date(2026, 10, day, hour, minute, 0).getTime()
    expect(usageLimit(`Claude AI usage limit reached|${Math.floor(at(19) / 1000)}`, now)).toEqual({ until: at(19) })
    expect(usageLimit('5-hour limit reached ∙ resets 7pm', now)).toEqual({ until: at(19) })
    expect(usageLimit('Weekly limit reached. Your limit resets at 9:30 AM', now)).toEqual({ until: at(9, 30, 15) })
    expect(usageLimit("You've hit your usage limit. Upgrade to Pro, or try again in 2 hours 13 minutes.", now)).toEqual({ until: now + (2 * 60 + 13) * 60_000 })
    expect(usageLimit('You have hit your usage limit. Try again at 9:41 PM.', now)).toEqual({ until: at(21, 41) })
    // Twelve is noon with pm and midnight with am.
    expect(usageLimit('Limit reached, resets 12pm', now)).toEqual({ until: at(12, 0, 15) })
    expect(usageLimit('Limit reached, resets 12am', now)).toEqual({ until: at(0, 0, 15) })
    expect(usageLimit('Try again in 5 days 3 hours: usage limit', now)).toEqual({ until: now + (5 * 24 + 3) * 3_600_000 })
    // It says there is a limit and not until when: the caller rests it for the usual time.
    expect(usageLimit('API Error: 429 Too Many Requests', now)).toEqual({})
    expect(usageLimit('Rate limit exceeded for this plan', now)).toEqual({})
    expect(usageLimit('Quota exceeded.', now)).toEqual({})
    // A moment already past is no moment to wait for.
    expect(usageLimit(`usage limit reached|${Math.floor(at(9) / 1000)}`, now)).toEqual({})
    // Other failures are not a limit.
    for (const other of ['OAuth access token has been revoked', 'Not signed in. Run grok login.', 'spawn ENOENT', 'The model is overloaded. Try again in 5 minutes.', 'upgrade required']) expect(usageLimit(other, now), other).toBeUndefined()
  })

  it('gives the agents a sign-in of their own when the person chooses it: the vendor\'s program runs in a home of its own, and goes back to the person\'s on their word', async () => {
    // A program that keeps its sign-in in its home folder, as the vendors' do, and says where its home is.
    fakeCli('homed-claude', `
home="\${CLAUDE_CONFIG_DIR:-personal}"
if [ "$1" = "--version" ]; then echo '2.1.0'; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  if [ "$home" = "personal" ] || [ -f "$home/auth" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}'; else echo '{"loggedIn":false}'; fi
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "login" ]; then echo signed-in > "$home/auth"; exit 0; fi
echo "$home" >> "${dir}/homed-claude.homes"
echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"OK"}'`)
    const homes = (): string[] => readFileSync(join(dir, 'homed-claude.homes'), 'utf8').trim().split('\n')
    const own = join(dir, 'accounts', 'claude-code')
    let ctx = await core([as(CLAUDE_CODE, 'homed-claude')])
    const runtime = (): NonNullable<ReturnType<typeof ctx.runtimes.get>> => ctx.runtimes.get('claude-code')!

    // As it always was: the person's own sign-in, and the switch on the card.
    const before = await runtime().status()
    expect(before.state).toBe('ready')
    expect(before.actions.map(action => action.id)).toEqual(['test', 'own-home', 'disconnect'])
    expect(await answer(ctx, 'claude-code')).toBe('OK')
    expect(homes()).toEqual(['personal'])
    expect(existsSync(own)).toBe(false)

    // The person chooses a sign-in of their own for the agents: it is not signed in yet, and the card says so.
    await runtime().act?.('own-home')
    const apart = await runtime().status()
    expect(apart.state).toBe('needs-setup')
    expect(apart.detail).toBe('Your agents have a sign-in of their own to Claude Code here, apart from yours, and it is not signed in yet. Sign in for them; your browser opens to finish.')
    expect(apart.actions.map(action => action.id)).toEqual(['login', 'check', 'shared-home'])
    // The home is this subscription's alone, in the app's data, and only this account on the computer reads it.
    expect(statSync(own).mode & 0o777).toBe(0o700)
    expect(JSON.parse(readFileSync(join(dir, 'subscriptions.json'), 'utf8'))).toMatchObject({ ownHome: ['claude-code'] })

    // Signing in is the vendor's own login, run in that home.
    await runtime().act?.('login')
    for (let turn = 0; turn < 100 && !existsSync(join(own, 'auth')); turn += 1) await new Promise(resolve => setTimeout(resolve, 20))
    expect(existsSync(join(own, 'auth'))).toBe(true)
    await runtime().act?.('check')
    for (let turn = 0; turn < 100 && (await runtime().status()).state !== 'ready'; turn += 1) await new Promise(resolve => setTimeout(resolve, 20))
    const signedIn = await runtime().status()
    expect(signedIn.state).toBe('ready')
    expect(signedIn.detail).toContain('Your agents use a sign-in of their own here, apart from yours.')
    expect(signedIn.actions.map(action => action.id)).toEqual(['test', 'shared-home', 'disconnect'])
    expect(await answer(ctx, 'claude-code')).toBe('OK')
    expect(homes()).toEqual(['personal', own])

    // Kept across a restart.
    await ctx.fiber.dispose()
    ctx = await core([as(CLAUDE_CODE, 'homed-claude')])
    expect(await answer(ctx, 'claude-code')).toBe('OK')
    expect(homes()).toEqual(['personal', own, own])

    // Back to the person's own sign-in on their word; the home of the agents is left as it is.
    await runtime().act?.('shared-home')
    expect((await runtime().status()).actions.map(action => action.id)).toEqual(['test', 'own-home', 'disconnect'])
    expect(await answer(ctx, 'claude-code')).toBe('OK')
    expect(homes()).toEqual(['personal', own, own, 'personal'])
    expect(JSON.parse(readFileSync(join(dir, 'subscriptions.json'), 'utf8'))).not.toHaveProperty('ownHome')
    expect(existsSync(join(own, 'auth'))).toBe(true)
    await ctx.fiber.dispose()
  })

  describe('with a sign-in of their own for the agents', () => {
    /**
     * A program that keeps its sign-in in its home folder and writes down each run with the home it ran in. Files
     * in the test's folder change how it behaves: `slow` delays status reads and turns, `hold-login` keeps sign-in
     * pending, `fail-login` makes sign-in fail, and `limit` makes turns say the plan's limit was reached.
     */
    const homed = (name: string): void => fakeCli(name, `
home="\${CLAUDE_CONFIG_DIR:-personal}"
echo "$1 $2 $home" >> "${dir}/${name}.runs"
if [ "$1" = "--version" ]; then echo '2.1.0'; exit 0; fi
if [ "$1" = "update" ]; then exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  if [ -f "${dir}/slow" ]; then sleep 0.4; fi
  if [ "$home" = "personal" ] || [ -f "$home/auth" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}'; else echo '{"loggedIn":false}'; fi
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "login" ]; then
  if [ -f "${dir}/hold-login" ]; then
    echo "$$" > "${dir}/login.pid"
    while [ -f "${dir}/hold-login" ]; do sleep 0.05; done
  fi
  if [ -f "${dir}/fail-login" ]; then exit 1; fi
  echo signed-in > "$home/auth"; exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "logout" ]; then rm -f "$home/auth"; exit 0; fi
if [ -f "${dir}/slow" ]; then sleep 0.4; fi
if [ -f "${dir}/limit" ]; then echo '{"type":"result","subtype":"success","is_error":true,"result":"You have hit your usage limit."}'; exit 0; fi
echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"OK"}'`)
    const runs = (name: string): string[] => readFileSync(join(dir, `${name}.runs`), 'utf8').trim().split('\n')
    const own = (): string => join(dir, 'accounts', 'claude-code')
    const ids = (status: { actions: Array<{ id: string }> }): string[] => status.actions.map(action => action.id)
    /** Sign the agents in, in their own home, and wait for the card to say so. */
    const signIn = async (ctx: Context): Promise<void> => {
      const runtime = ctx.runtimes.get('claude-code')
      await runtime?.act?.('login')
      for (let turn = 0; turn < 100 && !existsSync(join(own(), 'auth')); turn += 1) await new Promise(resolve => setTimeout(resolve, 20))
      await runtime?.act?.('check')
      for (let turn = 0; turn < 100 && (await runtime?.status())?.cli?.signedIn !== true; turn += 1) await new Promise(resolve => setTimeout(resolve, 20))
    }

    it('always offers the way back to the person\'s own sign-in: disconnected and signed out too', async () => {
      homed('way-back')
      const ctx = await core([as(CLAUDE_CODE, 'way-back')])
      const runtime = ctx.runtimes.get('claude-code')!
      await runtime.act?.('own-home')
      await signIn(ctx)
      expect((await runtime.status()).state).toBe('ready')

      // Disconnected: the card is about the agents' sign-in, says so, and offers the person's own.
      await runtime.act?.('disconnect')
      const disconnected = await runtime.status()
      expect(ids(disconnected)).toEqual(['connect', 'logout', 'shared-home'])
      expect(disconnected.detail).toContain('This is the sign-in your agents have of their own here, apart from yours.')

      // Signed out: it is the agents' sign-in that ends, in their home. The person's own is not touched.
      await runtime.act?.('logout')
      expect(runs('way-back')).toContain(`auth logout ${own()}`)
      expect(runs('way-back')).not.toContain('auth logout personal')
      expect(existsSync(join(own(), 'auth'))).toBe(false)
      const signedOut = await runtime.status()
      expect(ids(signedOut)).toEqual(['login', 'check', 'shared-home'])
      expect(signedOut.detail).toBe('Not connected. Your agents have a sign-in of their own to Claude Code here, apart from yours, and it is not signed in. Sign in for them, then connect it here.')

      // One press, and the card is the person's own sign-in again, which was signed in all along.
      await runtime.act?.('shared-home')
      const back = await runtime.status()
      expect(ids(back)).toEqual(['connect', 'logout'])
      expect(back.detail).not.toContain('of their own')
      expect(JSON.parse(readFileSync(join(dir, 'subscriptions.json'), 'utf8'))).not.toHaveProperty('ownHome')
      await ctx.fiber.dispose()
    })

    it('says the cards of the person\'s own sign-in as before, with no switch on them', async () => {
      homed('as-before')
      const ctx = await core([as(CLAUDE_CODE, 'as-before')])
      const runtime = ctx.runtimes.get('claude-code')!
      await runtime.act?.('disconnect')
      const disconnected = await runtime.status()
      expect(ids(disconnected)).toEqual(['connect', 'logout'])
      expect(disconnected.detail).toBe('Signed in with Claude Max. Connect it so your agents on this computer can use your plan.')
      await ctx.fiber.dispose()
    })

    it('runs every read and every turn in the agents\' home, and the update as the person runs it', async () => {
      homed('every-run')
      const ctx = await core([as(CLAUDE_CODE, 'every-run')])
      const runtime = ctx.runtimes.get('claude-code')!
      await runtime.act?.('own-home')
      await signIn(ctx)
      expect((await runtime.status()).cliVersion).toBe('2.1.0')
      expect(runs('every-run')).toContain(`--version  ${own()}`)
      writeFileSync(join(dir, 'every-run.runs'), '')
      expect(await answer(ctx, 'claude-code')).toBe('OK')
      expect(runs('every-run').some(line => line.startsWith('--version'))).toBe(false)
      expect(runs('every-run').every(line => line.endsWith(` ${own()}`))).toBe(true)
      // Updating is of the program both sign-ins share: it is not sent to look for it in the agents' home.
      await runtime.act?.('update')
      expect(runs('every-run').at(-1)).toBe('update  personal')
      await ctx.fiber.dispose()
    })

    it('goes before a home the app itself was started with, and leaves that one alone when the person uses their own', async () => {
      homed('preset')
      vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'started-with'))
      try {
        const ctx = await core([as(CLAUDE_CODE, 'preset')])
        const runtime = ctx.runtimes.get('claude-code')!
        // The person's own sign-in is wherever their environment says it is.
        await runtime.status()
        expect(runs('preset').at(-1)).toBe(`auth status ${join(dir, 'started-with')}`)
        await runtime.act?.('own-home')
        await runtime.status()
        expect(runs('preset').at(-1)).toBe(`auth status ${own()}`)
        await ctx.fiber.dispose()
      } finally {
        vi.unstubAllEnvs()
      }
    })

    it('does not take a status read of the other sign-in, still on its way at the switch, for this one\'s', async () => {
      homed('in-flight')
      const ctx = await core([as(CLAUDE_CODE, 'in-flight')])
      const runtime = ctx.runtimes.get('claude-code')!
      writeFileSync(join(dir, 'slow'), '')
      // A read of the person's own sign-in begins, and before it ends the person moves the agents to their own.
      const early = runtime.status()
      await new Promise(resolve => setTimeout(resolve, 100))
      await runtime.act?.('own-home')
      // Neither the card that was being made, nor one asked for while that read is still on its way, nor the next
      // one says ready: that home was never signed in.
      const during = runtime.status()
      expect((await early).state).toBe('needs-setup')
      expect((await during).state).toBe('needs-setup')
      const next = await runtime.status()
      expect(next.state).toBe('needs-setup')
      expect(ids(next)).toEqual(['login', 'check', 'shared-home'])
      expect(runs('in-flight')).toContain(`auth status ${own()}`)
      // And the other way: back to the person's own while a read of the agents' is on its way.
      await runtime.act?.('check')
      const late = runtime.status()
      await new Promise(resolve => setTimeout(resolve, 100))
      await runtime.act?.('shared-home')
      expect((await late).state).toBe('ready')
      expect((await runtime.status()).state).toBe('ready')
      await ctx.fiber.dispose()
    })

    it('names the agents\' home in the command for a terminal, which knows nothing of it', async () => {
      homed('hint')
      const ctx = await core([as(CLAUDE_CODE, 'hint')])
      const runtime = ctx.runtimes.get('claude-code')!
      expect((await runtime.status()).cli?.login).toBe('hint auth login --claudeai')
      await runtime.act?.('own-home')
      const command = `CLAUDE_CONFIG_DIR='${own()}' hint auth login --claudeai`
      expect((await runtime.status()).cli?.login).toBe(command)
      // A sign-in that fails says the same command: run as it is, it signs in the agents' home and not the person's.
      writeFileSync(join(dir, 'fail-login'), '')
      await runtime.act?.('login')
      for (let turn = 0; turn < 100 && !(await runtime.status()).detail.startsWith('Signing in did not finish.'); turn += 1) await new Promise(resolve => setTimeout(resolve, 20))
      expect((await runtime.status()).detail).toBe(`Signing in did not finish. Run \`${command}\` in a terminal, then press Check again.`)
      // What was known of one sign-in is dropped at the switch: the failure was of the agents' sign-in.
      await runtime.act?.('shared-home')
      expect((await runtime.status()).state).toBe('ready')
      await runtime.act?.('own-home')
      expect((await runtime.status()).detail).toBe('Your agents have a sign-in of their own to Claude Code here, apart from yours, and it is not signed in yet. Sign in for them; your browser opens to finish.')
      await ctx.fiber.dispose()
    })

    it('drops a rest for the plan\'s limit at the switch: the other sign-in may be another plan', async () => {
      homed('rested')
      const ctx = await core([as(CLAUDE_CODE, 'rested')])
      const runtime = ctx.runtimes.get('claude-code')!
      writeFileSync(join(dir, 'limit'), '')
      await expect(answer(ctx, 'claude-code')).rejects.toThrow(/usage limit/)
      expect((await runtime.status()).state).toBe('busy')
      rmSync(join(dir, 'limit'))
      await runtime.act?.('own-home')
      expect((await runtime.status()).state).toBe('needs-setup')
      await runtime.act?.('shared-home')
      expect((await runtime.status()).state).toBe('ready')

      // A turn still running at the switch ends in the sign-in it began with: what it says of that one's limit is
      // not put on the other.
      writeFileSync(join(dir, 'limit'), '')
      writeFileSync(join(dir, 'slow'), '')
      const turn = answer(ctx, 'claude-code').then(() => 'answered', () => 'failed')
      await new Promise(resolve => setTimeout(resolve, 150))
      await runtime.act?.('own-home')
      expect(await turn).toBe('failed')
      rmSync(join(dir, 'slow'))
      // The agents' own sign-in is not resting: it is only not signed in.
      expect((await runtime.status()).state).toBe('needs-setup')
      await runtime.act?.('shared-home')
      expect((await runtime.status()).state).toBe('ready')
      await ctx.fiber.dispose()
    })

    it('ends a sign-in that was on its way for the other sign-in, at the switch', async () => {
      homed('half-way')
      const ctx = await core([as(CLAUDE_CODE, 'half-way')], undefined, [])
      const runtime = ctx.runtimes.get('claude-code')!
      const hold = join(dir, 'hold-login')
      try {
        await runtime.act?.('connect')
        await runtime.act?.('own-home')
        writeFileSync(hold, '')
        // Keep the login pending until the switch cancels it, even if either process is delayed.
        await runtime.act?.('login')
        const pid = await vi.waitFor(() => {
          const value = readFileSync(join(dir, 'login.pid'), 'utf8')
          expect(value).toMatch(/^\d+\n$/)
          return Number(value)
        }, { timeout: 5_000 })
        expect((await runtime.status()).state).toBe('busy')
        await runtime.act?.('shared-home')
        expect((await runtime.status()).state).toBe('ready')
        await vi.waitFor(() => {
          expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
        }, { timeout: 5_000 })
        expect(existsSync(join(own(), 'auth'))).toBe(false)
        expect((await runtime.status()).state).toBe('ready')
      } finally {
        await ctx.fiber.dispose()
        rmSync(hold, { force: true })
      }
    })

    it('sets the home\'s mode again when the folder was already there with a wider one', async () => {
      homed('wide')
      mkdirSync(own(), { recursive: true })
      chmodSync(own(), 0o755)
      const ctx = await core([as(CLAUDE_CODE, 'wide')])
      await ctx.runtimes.get('claude-code')?.act?.('own-home')
      await ctx.runtimes.get('claude-code')?.status()
      expect(statSync(own()).mode & 0o777).toBe(0o700)
      await ctx.fiber.dispose()
    })

    it('reads Codex and Grok in their own homes too', async () => {
      fakeCli('homed-codex', `echo "$1 $2 \${CODEX_HOME:-personal}" >> "${dir}/homed-codex.runs"\nif [ "$1" = "login" ]; then echo 'Logged in using ChatGPT'; exit 0; fi`)
      fakeCli('homed-grok', `echo "$1 $2 \${GROK_HOME:-personal}" >> "${dir}/homed-grok.runs"\necho "Default model: grok-4.6"; echo "  * grok-4.6 (default)"`)
      const ctx = await core([as(CODEX, 'homed-codex'), as(GROK, 'homed-grok')])
      for (const id of ['codex', 'grok']) {
        await ctx.runtimes.get(id)?.status()
        expect(runs(`homed-${id}`).every(line => line.endsWith(' personal')), id).toBe(true)
        await ctx.runtimes.get(id)?.act?.('own-home')
        writeFileSync(join(dir, `homed-${id}.runs`), '')
        await ctx.runtimes.get(id)?.status()
        expect(runs(`homed-${id}`).length, id).toBeGreaterThan(0)
        expect(runs(`homed-${id}`).every(line => line.endsWith(` ${join(dir, 'accounts', id)}`)), id).toBe(true)
      }
      await ctx.fiber.dispose()
    })
  })

  it('offers no separate sign-in for a vendor whose program cannot move its home, and names the variable for the three that can', async () => {
    fakeCli('fixed-claude', `
if [ "$1" = "auth" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}'; exit 0; fi
echo ok`)
    const { home: _none, ...fixed } = as(CLAUDE_CODE, 'fixed-claude')
    const ctx = await core([fixed])
    expect((await ctx.runtimes.get('claude-code')?.status())?.actions.map(action => action.id)).toEqual(['test', 'disconnect'])
    await expect(ctx.runtimes.get('claude-code')?.act?.('own-home')).rejects.toThrow('Claude Code cannot keep a separate sign-in for agents.')
    expect([CLAUDE_CODE.home, CODEX.home, GROK.home]).toEqual(['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GROK_HOME'])
    await ctx.fiber.dispose()
  })

  it('skips project tools that npm puts on PATH, and asks to update a Claude Code too old to check', async () => {
    const tools = join(dir, 'node_modules', '.bin')
    mkdirSync(tools, { recursive: true })
    writeFileSync(join(tools, 'fake-old-claude'), '#!/bin/sh\necho ok\n')
    chmodSync(join(tools, 'fake-old-claude'), 0o755)
    process.env['PATH'] = `${tools}${delimiter}${process.env['PATH'] ?? ''}`
    fakeCli('fake-claude', `echo "error: unknown option '--json'" >&2; exit 1`)
    const ctx = await core([as(CLAUDE_CODE, 'fake-old-claude'), { ...as(CLAUDE_CODE, 'fake-claude'), id: 'claude-old' }])
    expect((await ctx.runtimes.get('claude-code')?.status())?.state).toBe('unavailable')
    const old = await ctx.runtimes.get('claude-old')?.status()
    expect(old?.detail).toContain('too old to check its sign-in')
    expect(old?.detail).toContain('Update it here')
    // The update comes first: a sign-in it cannot do would do nothing.
    expect(old?.actions.map(action => action.id)).toEqual(['update', 'check'])
    await ctx.fiber.dispose()
  })

  it('offers the update before connecting too, and says why a sign-in did not finish', async () => {
    fakeCli('fake-claude', `echo "error: unknown option '--json'" >&2; exit 1`)
    const ctx = await core([as(CLAUDE_CODE, 'fake-claude')], undefined, [])
    const old = await ctx.runtimes.get('claude-code')?.status()
    expect(old?.state).toBe('needs-setup')
    expect(old?.actions[0]).toMatchObject({ id: 'update', primary: true })
    await ctx.fiber.dispose()

    rmSync(join(dir, 'subscriptions.json'), { force: true })
    fakeCli('fake-claude', `
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then echo '{"loggedIn":false}'; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "login" ]; then echo "Could not open a browser" >&2; exit 1; fi`)
    const fresh = await core([as(CLAUDE_CODE, 'fake-claude')], undefined, [])
    await fresh.runtimes.act('claude-code', 'login')
    for (let i = 0; i < 100 && (await fresh.runtimes.get('claude-code')?.status())?.state === 'busy'; i++) await new Promise(resolve => setTimeout(resolve, 20))
    const after = await fresh.runtimes.get('claude-code')?.status()
    expect(after?.detail).toContain('Signing in did not finish')
    await fresh.fiber.dispose()
  })

  it('shows the code a device login prints and opens its page, only on the vendor\'s own host', async () => {
    fakeCli('fake-grok', `
if [ "$1" = "--version" ]; then echo 'grok 1.0.0'; exit 0; fi
if [ "$1" = "models" ]; then echo "You are not authenticated."; exit 0; fi
printf 'To sign in, open this URL in your browser:\\n\\n  \\033[1mhttps://accounts.x.ai/oauth2/device?user_code=8CVS-H686\\033[0m\\n\\nWaiting for authorization...\\n'
sleep 30`)
    const opened: string[] = []
    const ctx = await core([as(GROK, 'fake-grok')], url => opened.push(url))
    await ctx.runtimes.act('grok', 'login')
    for (let i = 0; i < 100 && opened.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
    expect(opened).toEqual(['https://accounts.x.ai/oauth2/device?user_code=8CVS-H686'])
    expect(readFileSync(join(dir, 'fake-grok.args'), 'utf8').split('\n')).toEqual(expect.arrayContaining(['login', '--device-auth']))
    const waiting = await ctx.runtimes.get('grok')?.status()
    expect(waiting?.state).toBe('busy')
    expect(waiting?.detail).toContain('Confirm the code 8CVS-H686 on accounts.x.ai')
    expect(waiting?.actions[0]).toMatchObject({ id: 'open', href: 'https://accounts.x.ai/oauth2/device?user_code=8CVS-H686' })
    await ctx.runtimes.act('grok', 'cancel')
    for (let i = 0; i < 100 && (await ctx.runtimes.get('grok')?.status())?.state === 'busy'; i++) await new Promise(resolve => setTimeout(resolve, 10))
    expect((await ctx.runtimes.get('grok')?.status())?.state).toBe('needs-setup')

    expect(readLogin('Open https://evil.example/x.ai?user_code=AAAA-BBBB now', ['x.ai'])).toEqual({ code: 'AAAA-BBBB' })
    expect(readLogin('Visit https://auth.openai.com/codex/device and enter ABCD-12345', ['openai.com'])).toEqual({ url: 'https://auth.openai.com/codex/device', code: 'ABCD-12345' })
    await ctx.fiber.dispose()
  })

  it('uses a subscription only once the person connects it on this computer, keeps that across starts, and signs out only on request', async () => {
    fakeCli('fake-claude', `
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  if [ -f "${dir}/signed-out" ]; then echo '{"loggedIn":false}'; else echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}'; fi
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "logout" ]; then touch "${dir}/signed-out"; exit 0; fi
cat > /dev/null
echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"OK"}'`)
    const ctx = await core([as(CLAUDE_CODE, 'fake-claude')], undefined, null)
    const fresh = await ctx.runtimes.get('claude-code')?.status()
    expect(fresh).toMatchObject({ state: 'needs-setup' })
    expect(fresh?.detail).toContain('Signed in with Claude Max. Connect it so your agents on this computer can use your plan.')
    expect(fresh?.actions.map(action => action.id)).toEqual(['connect', 'logout'])
    await expect(answer(ctx, 'claude-code')).rejects.toThrow('Claude Code is not connected.')

    await ctx.runtimes.act('claude-code', 'connect')
    expect((await ctx.runtimes.get('claude-code')?.status())?.actions.map(action => action.id)).toEqual(['test', 'own-home', 'disconnect'])
    await ctx.runtimes.act('claude-code', 'test')
    expect((await ctx.runtimes.get('claude-code')?.status())?.detail).toMatch(/Tested just now: it answered in \d+\.\d s\./)
    await ctx.fiber.dispose()

    const again = await core([as(CLAUDE_CODE, 'fake-claude')], undefined, null)
    expect((await again.runtimes.get('claude-code')?.status())?.state).toBe('ready')
    await again.runtimes.act('claude-code', 'disconnect')
    expect((await again.runtimes.get('claude-code')?.status())?.actions[0]?.id).toBe('connect')
    await again.runtimes.act('claude-code', 'logout')
    expect(readFileSync(join(dir, 'fake-claude.args'), 'utf8').split('\n')).toEqual(expect.arrayContaining(['auth', 'logout']))
    expect((await again.runtimes.get('claude-code')?.status())?.actions.map(action => action.id)).toEqual(['login', 'check'])
    await again.fiber.dispose()
  })

  it('keeps the subscriptions agents already used when updating from the time they connected by themselves', async () => {
    fakeCli('fake-claude', `if [ "$1" = "auth" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro"}'; exit 0; fi`)
    fakeCli('fake-codex', `if [ "$1" = "login" ]; then echo 'Logged in using ChatGPT'; exit 0; fi`)
    writeFileSync(join(dir, 'bots.json'), JSON.stringify([{ id: 'b1', name: 'Scout', runtime: 'claude-code' }]))
    const ctx = await core([as(CLAUDE_CODE, 'fake-claude'), as(CODEX, 'fake-codex')], undefined, null)
    expect(JSON.parse(readFileSync(join(dir, 'subscriptions.json'), 'utf8'))).toEqual({ connected: ['claude-code'] })
    expect((await ctx.runtimes.get('codex')?.status())?.state).toBe('needs-setup')
    await ctx.fiber.dispose()

    rmSync(join(dir, 'subscriptions.json'))
    writeFileSync(join(dir, 'subscriptions.json'), JSON.stringify({ disconnected: ['codex'] }))
    const earlier = await core([as(CLAUDE_CODE, 'fake-claude'), as(CODEX, 'fake-codex')], undefined, null)
    expect(JSON.parse(readFileSync(join(dir, 'subscriptions.json'), 'utf8'))).toEqual({ connected: ['claude-code'] })
    await earlier.fiber.dispose()
  })

  it('shows how to install each CLI, with the vendor\'s own command where it publishes one', () => {
    expect(installSteps(GROK, 'darwin')[0]).toMatchObject({ command: 'curl -fsSL https://x.ai/cli/install.sh | bash' })
    expect(installSteps(GROK, 'win32')[0]?.command).toBeUndefined()
    expect(installSteps(CODEX, 'linux')[0]?.command).toBe('npm install -g @openai/codex')
    expect(installSteps(GROK, 'darwin')[1]?.text).toContain('SuperGrok or X Premium')
  })

  it('shows the vendor\'s reason for refusing an old CLI, and offers the vendor\'s update', async () => {
    fakeCli('fake-grok', `
if [ "$1" = "models" ]; then echo "Default model: grok-4.7"; echo "  * grok-4.7 (default)"; exit 0; fi
if [ "$1" = "update" ]; then exit 0; fi
cat <<'JSON'
{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["Internal error: {\\n  \\"message\\": \\"API error (status 426 Upgrade Required): Your Grok CLI version (1.0.4) is outdated. Please update.\\",\\n  \\"http_status\\": 426\\n}"]}
JSON`)
    const ctx = await core([as(GROK, 'fake-grok')])
    await expect(answer(ctx, 'grok')).rejects.toThrow(/^Your Grok CLI version \(1\.0\.4\) is outdated\. Please update\.$/)
    const stale = await ctx.runtimes.get('grok')?.status()
    expect(stale?.state).toBe('needs-setup')
    expect(stale?.actions[0]).toMatchObject({ id: 'update', primary: true })
    expect(stale?.detail).toContain('is outdated')
    await ctx.runtimes.act('grok', 'update')
    expect((await ctx.runtimes.get('grok')?.status())?.actions.map(action => action.id)).toEqual(['test', 'own-home', 'disconnect'])
    await ctx.fiber.dispose()
  })
})

it.each(['ask', 'live approval', 'full', 'legacy', 'review'])('limits Claude file tools in %s turns', async mode => {
  fakeCli('protected-claude', `printf '%s' "$PWD" > "${dir}/cwd"
echo '{"type":"result","subtype":"success","is_error":false,"result":"OK"}'`)
  const ctx = await core([{ ...as(CLAUDE_CODE, 'protected-claude'), account: async () => ({ signedIn: true, detail: '', models: [], defaultModel: '' }) }])
  try {
    const runtime = ctx.runtimes.get('claude-code')!
    const data = realpathSync(dir)
    const work = join(dirname(data), `${basename(data)}-worktrees`)
    const workspace = mode === 'legacy' ? join(data, 'worktrees', 'project', 'task') : join(work, 'project', 'task')
    mkdirSync(workspace, { recursive: true })
    const request = { bot, model: '', signal: new AbortController().signal, messages: [{ role: 'user' as const, content: 'hi', at: 0 }] }
    for await (const _ of runtime.chat(request)) { /* Drain the turn. */ }
    expect(readFileSync(join(dir, 'cwd'), 'utf8')).toBe(join(work, '.runtime', 'workspace'))
    for await (const _ of runtime.chat({ ...request, reviewOnly: mode === 'review', workspace: { folder: workspace, access: mode === 'full' ? 'full' : 'ask', live: mode === 'live approval' } })) { /* Drain the turn. */ }
    const args = readFileSync(join(dir, 'protected-claude.args'), 'utf8').split('\n')
    const { permissions } = JSON.parse(args[args.lastIndexOf('--settings') + 1]!)
    if (mode === 'legacy') expect(permissions).toMatchObject({ blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true })
    else expect(permissions.deny).toEqual(expect.arrayContaining([`Read(/${data}/**)`, `Edit(/${data}/**)`]))
    if (mode === 'live approval') expect(permissions.ask).toContain('Bash')
  } finally { await ctx.fiber.dispose() }
})

it.each(['chosen work folder', 'unusable root'] as const)('keeps the chat workspace beside the data folder with a %s', async scenario => {
  fakeCli('placed-claude', `printf '%s' "$PWD" > "${dir}/cwd"
echo '{"type":"result","subtype":"success","is_error":false,"result":"OK"}'`)
  const data = realpathSync(dir)
  const work = join(dirname(data), `${basename(data)}-worktrees`)
  const disk = mkdtempSync(join(tmpdir(), 'perkos-chosen-disk-'))
  if (scenario === 'chosen work folder') new WorkFolder(dir).select(disk)
  else writeFileSync(work, 'not a folder')
  const ctx = await core([{ ...as(CLAUDE_CODE, 'placed-claude'), account: async () => ({ signedIn: true, detail: '', models: [], defaultModel: '' }) }])
  let cwd: string | undefined
  try {
    const runtime = ctx.runtimes.get('claude-code')!
    const request = { bot, model: '', signal: new AbortController().signal, messages: [{ role: 'user' as const, content: 'hi', at: 0 }] }
    for await (const _ of runtime.chat(request)) { /* Drain the turn. */ }
    cwd = readFileSync(join(dir, 'cwd'), 'utf8')
    if (scenario === 'chosen work folder') expect(cwd).toBe(join(work, '.runtime', 'workspace'))
    else expect(dirname(cwd)).toBe(realpathSync(tmpdir()))
    expect(cwd.startsWith(data + sep)).toBe(false)
    expect(cwd.startsWith(realpathSync(disk) + sep)).toBe(false)
  } finally {
    await ctx.fiber.dispose()
    if (scenario === 'unusable root' && cwd !== undefined) rmSync(cwd, { recursive: true, force: true })
    rmSync(disk, { recursive: true, force: true })
  }
})

it('refuses to give Codex a temporary grant through a redirected task folder', async () => {
  fakeCli('protected-codex', `echo '{"type":"item.completed","item":{"type":"agent_message","text":"OK"}}'`)
  const ctx = await core([{ ...as(CODEX, 'protected-codex'), account: async () => ({ signedIn: true, detail: '', models: [], defaultModel: '' }) }])
  try {
    const data = realpathSync(dir)
    const workspace = join(dirname(data), `${basename(data)}-worktrees`, 'project', 'task')
    mkdirSync(workspace, { recursive: true })
    symlinkSync(data, join(workspace, '.perkos'), 'junction')
    const run = async () => {
      for await (const _ of ctx.runtimes.get('codex')!.chat({
        bot, model: '', signal: new AbortController().signal, messages: [{ role: 'user', content: 'hi', at: 0 }],
        workspace: { folder: workspace, access: 'ask' },
      })) { /* Drain the turn. */ }
    }
    await expect(run()).rejects.toThrow('temporary folder is redirected')
  } finally { await ctx.fiber.dispose() }
})

describe('where vendor CLIs are found', () => {
  it('looks inside the ChatGPT app for Codex on macOS only', async () => {
    const { binaryDirs } = await import('../src/main/core/cli')
    expect(binaryDirs('/Users/me', 'darwin')).toContain('/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin')
    expect(binaryDirs('/Users/me', 'darwin')).toContain('/Users/me/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin')
    expect(binaryDirs('/home/me', 'linux').some(dir => dir.includes('ChatGPT.app'))).toBe(false)
  })
})

it('subscription executes reviewOnly with review arguments rather than ordinary chat', async () => {
  fakeCli('fake-grok', `echo '{"type":"result","subtype":"success","result":"VERDICT: approve"}'`)
  const ctx = await core([as(GROK, 'fake-grok')])
  try {
    const runtime = ctx.runtimes.get('grok')!
    for await (const _chunk of runtime.chat({
      bot: { ...bot, runtime: 'grok' }, model: '', signal: new AbortController().signal,
      messages: [{ role: 'user', content: 'Review this', at: 0 }], reviewOnly: true,
      workspace: { folder: dir, access: 'full' },
    })) { /* Drain the actual adapter. */ }
    const args = readFileSync(join(dir, 'fake-grok.args'), 'utf8').split('\n')
    expect(args).toEqual(expect.arrayContaining(['--tools', '', '--max-turns', '1']))
  } finally { await ctx.fiber.dispose() }
})

it('reports known CLI context windows and leaves unknown models to the fallback', async () => {
  const ctx = await core([CLAUDE_CODE, GROK, CODEX])
  try {
    const claude = ctx.runtimes.get('claude-code')!
    expect(claude.contextWindow?.('sonnet')).toBe(200_000)
    expect(claude.contextWindow?.('sonnet[1m]')).toBe(1_000_000)
    expect(claude.contextWindow?.('claude-sonnet-4-6')).toBe(200_000)
    expect(ctx.runtimes.get('grok')!.contextWindow?.('grok-4.7')).toBe(500_000)
    expect(ctx.runtimes.get('grok')!.contextWindow?.('grok-4-1-fast-reasoning')).toBe(2_000_000)
    expect(ctx.runtimes.get('codex')!.contextWindow?.('gpt-6.1-sol')).toBe(500_000)
    expect(ctx.runtimes.get('codex')!.contextWindow?.('gpt-5-codex')).toBe(272_000)
    for (const id of ['claude-code', 'grok', 'codex']) {
      for (const model of ['unknown-model', 'unknown[1m]', 'toString', '']) {
        expect(ctx.runtimes.get(id)!.contextWindow?.(model)).toBeUndefined()
      }
    }
  } finally { await ctx.fiber.dispose() }
})

/** The stand-in's reason when TMPDIR is not a turn folder under this test's `.perkos` directory. */
function outsideTempCopyReason(folder: string): string {
  return `refusing to copy TMPDIR outside ${folder}/.perkos`
}

/**
 * A stand-in that copies its turn folder, as an interrupted turn would leave it.
 * It copies only when TMPDIR is inside this test's `.perkos` folder, and it drops one trailing slash first.
 * On macOS the system temp folder ends in `/`, so `"$TMPDIR-leftover"` is inside the source and the copy never ends.
 */
function leftoverTempCli(): void {
  fakeCli('temp-vendor', `cat >/dev/null
if [ "$1" != "--version" ]; then
  tmp="\${TMPDIR%/}"
  case "\$tmp" in
    "${dir}/.perkos/"*) ;;
    *) printf '%s\\n' "${outsideTempCopyReason(dir)}: \$tmp" >&2; exit 1 ;;
  esac
  echo 'unfinished work' > "\$tmp/scratch"
  cp -R "\$tmp" "\$tmp-leftover"
  printf '%s' "\$tmp-leftover" > "${dir}/leftover-path"
fi`)
}

it.each([CODEX, CLAUDE_CODE])('keeps a leftover $id temporary folder out of git status', async (vendor) => {
  execFileSync('git', ['init', dir])
  await gitExclude(dir, '.perkos/')
  leftoverTempCli()
  const ctx = await core([{ ...as(vendor, 'temp-vendor'), account: async () => ({ signedIn: true, detail: 'Signed in', models: [], defaultModel: '' }) }])
  try {
    for await (const _chunk of ctx.runtimes.get(vendor.id)!.chat({
      bot, model: '', signal: new AbortController().signal,
      messages: [{ role: 'user', content: 'hi', at: 0 }], workspace: { folder: dir, access: 'ask' },
    })) { /* Drain the real process adapter. */ }
    // Preserve a copy of the real turn folder to represent an interrupted turn's leftovers.
    const leftover = readFileSync(join(dir, 'leftover-path'), 'utf8')
    expect(readFileSync(join(leftover, 'scratch'), 'utf8')).toBe('unfinished work\n')
    const status = execFileSync('git', ['-C', dir, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' })
    expect(status).toContain('leftover-path')
    expect(status).not.toContain('.perkos')
    expect(status).not.toContain('scratch')
  } finally { await ctx.fiber.dispose() }
})

it.each([CODEX, CLAUDE_CODE])('fails a $id turn whose temporary folder is outside the test directory', async (vendor) => {
  const outside = mkdtempSync(join(tmpdir(), 'perkos-outside-tmp-'))
  const previous = process.env['TMPDIR']
  // A trailing slash is how macOS names the system temp folder. Full access leaves that TMPDIR unchanged.
  process.env['TMPDIR'] = `${outside}/`
  let ctx: Context | undefined
  try {
    leftoverTempCli()
    ctx = await core([{ ...as(vendor, 'temp-vendor'), account: async () => ({ signedIn: true, detail: 'Signed in', models: [], defaultModel: '' }) }])
    const runtime = ctx.runtimes.get(vendor.id)!
    const turn = async () => {
      for await (const _chunk of runtime.chat({
        bot, model: '', signal: new AbortController().signal,
        messages: [{ role: 'user', content: 'hi', at: 0 }], workspace: { folder: dir, access: 'full' },
      })) { /* Drain the real process adapter. */ }
    }
    await expect(turn()).rejects.toThrow(`${outsideTempCopyReason(dir)}: ${outside}`)
    expect(existsSync(join(outside, 'scratch'))).toBe(false)
    expect(existsSync(join(outside, '-leftover'))).toBe(false)
    expect(existsSync(`${outside}-leftover`)).toBe(false)
    expect(existsSync(join(dir, 'leftover-path'))).toBe(false)
  } finally {
    if (previous === undefined) delete process.env['TMPDIR']
    else process.env['TMPDIR'] = previous
    await ctx?.fiber.dispose()
    rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

it.each([{ vendor: CODEX, live: false }, { vendor: CLAUDE_CODE, live: false }, { vendor: CLAUDE_CODE, live: true }])('gives each non-Full $vendor.id turn a workspace temp folder (live: $live) and cleans up', async ({ vendor, live }) => {
  fakeCli('temp-vendor', `cat >/dev/null
printf '%s\\n' "$TMPDIR" "$TMP" "$TEMP" >> "${dir}/temp-env"
if [ "$1" != "--version" ]; then
  test "$(pwd -P)" = "$(cd "${dir}" && pwd -P)" || { echo 'wrong task working directory' >&2; exit 4; }
  case "$TMPDIR" in
    "${dir}"/.perkos/.perkos-*) test -d "$TMPDIR" || exit 2 ;;
  esac
  case "$TMPDIR" in
    "${dir}"/.perkos/.perkos-claude-code-tmp-*) test "$CLAUDE_CODE_TMPDIR" = "$TMPDIR" || exit 3 ;;
  esac
  if [ -f "${dir}/fail-turn" ]; then echo 'turn failed' >&2; exit 1; fi
  echo '{"type":"item.completed","item":{"type":"agent_message","text":"OK"}}'
fi`)
  const ctx = await core([{ ...as(vendor, 'temp-vendor'), account: async () => ({ signedIn: true, detail: 'Signed in', models: [], defaultModel: '' }) }])
  const run = async (access: 'ask' | 'full') => {
    for await (const _chunk of ctx.runtimes.get(vendor.id)!.chat({
      bot, model: '', signal: new AbortController().signal,
      messages: [{ role: 'user', content: 'hi', at: 0 }], workspace: { folder: dir, access, live },
    })) { /* Drain the real process adapter. */ }
  }
  try {
    for (const failing of [false, false, true]) {
      if (failing) writeFileSync(join(dir, 'fail-turn'), '')
      if (failing) await expect(run('ask')).rejects.toThrow('turn failed')
      else await run('ask')
    }
    const paths = readFileSync(join(dir, 'temp-env'), 'utf8').trim().split('\n').filter(path => path.startsWith(join(dir, '.perkos', `.perkos-${vendor.id}-tmp-`)))
    expect(paths).toHaveLength(9)
    const turns = [paths.slice(0, 3), paths.slice(3, 6), paths.slice(6, 9)]
    for (const turn of turns) {
      expect(new Set(turn).size).toBe(1)
      expect(existsSync(turn[0]!)).toBe(false)
    }
    expect(new Set(paths).size).toBe(3)
    rmSync(join(dir, 'fail-turn'))
    writeFileSync(join(dir, 'temp-env'), '')
    await run('full')
    const fullPaths = readFileSync(join(dir, 'temp-env'), 'utf8').trim().split('\n')
    // An array has no partial match in toContain: look at each path, so a Full access turn that got a folder fails here.
    expect(fullPaths.filter(path => path.startsWith(join(dir, '.perkos', `.perkos-${vendor.id}-tmp-`)))).toEqual([])
  } finally { await ctx.fiber.dispose() }
})

it.each([CODEX, CLAUDE_CODE])('gives a $id Ask turn in a task step that step\'s folder, granted with --add-dir, and none to a folder review', async vendor => {
  // A short work folder path, so the step's folder is short enough to be a TMPDIR.
  const short = realpathSync(mkdtempSync(join('/tmp', 'pk-')))
  fakeCli('temp-vendor', `cat >/dev/null
case "$1" in
  exec|-p)
    printf '%s\\n' "$*" >> "${dir}/turn-args"
    printf '%s\\n' "$TMPDIR" "\${CLAUDE_CODE_TMPDIR:-none}" >> "${dir}/temp-env"
    test -d "$TMPDIR" || exit 2
    echo '{"type":"item.completed","item":{"type":"agent_message","text":"OK"}}' ;;
esac`)
  const ctx = await core([{ ...as(vendor, 'temp-vendor'), account: async () => ({ signedIn: true, detail: 'Signed in', models: [], defaultModel: '' }) }])
  try {
    const data = join(short, 'd')
    mkdirSync(data)
    const storage = new WorkFolder(data)
    const turn = async (reviewOnly: boolean) => {
      for await (const _chunk of ctx.runtimes.get(vendor.id)!.chat({
        bot, model: '', signal: new AbortController().signal, ...(reviewOnly ? { reviewOnly } : {}),
        messages: [{ role: 'user', content: 'hi', at: 0 }], workspace: { folder: dir, access: 'ask' },
      })) { /* Drain the real process adapter. */ }
    }
    const step = await withTaskStep('task-1', 'build', () => storage.taskTmp('task-1'), async () => {
      await turn(false)
      return readFileSync(join(dir, 'temp-env'), 'utf8').trim().split('\n')[0]!
    })
    expect(dirname(step)).toBe(storage.taskTmp('task-1'))
    expect(readFileSync(join(dir, 'turn-args'), 'utf8')).toMatch(new RegExp(`^${vendor.id === CODEX.id ? 'exec' : '-p'} --add-dir ${step} `))
    expect(readFileSync(join(dir, 'temp-env'), 'utf8').trim().split('\n')).toEqual([step, vendor.id === CLAUDE_CODE.id ? step : 'none'])
    // Neither the step's folder nor a folder in the workspace is left.
    await expect.poll(() => existsSync(step)).toBe(false)
    expect(existsSync(join(dir, '.perkos'))).toBe(false)

    writeFileSync(join(dir, 'turn-args'), '')
    await withTaskStep('task-1', 'review', () => storage.taskTmp('task-1'), () => turn(true))
    const review = readFileSync(join(dir, 'turn-args'), 'utf8')
    expect(review).not.toBe('')
    expect(review).not.toContain('--add-dir')
  } finally {
    await ctx.fiber.dispose()
    rmSync(short, { recursive: true, force: true })
  }
})

it.each([true, false])('uses Claude effort only when this computer’s CLI advertises the flag: %s', async supported => {
  fakeCli('effort-claude', `
if [ "$1" = "--version" ]; then echo '2.1.126'; exit 0; fi
cat >/dev/null
echo '{"type":"result","subtype":"success","is_error":false,"result":"OK"}'
`, supported ? '--effort <level> Reasoning effort (choices: low, medium, high)' : 'Usage: old CLI')
  const vendor = { ...CLAUDE_CODE, binary: 'effort-claude',
    account: async () => ({ signedIn: true, detail: '', models: ['sonnet'], defaultModel: 'sonnet' }) }
  const ctx = await core([vendor])
  try {
    const runtime = ctx.runtimes.get('claude-code')!
    const status = await runtime.status()
    expect(status.effortLevels).toEqual(supported ? ['low', 'medium', 'high'] : [])
    expect(status.modelCatalog).toBeUndefined()
    const chunks: RuntimeChunk[] = []
    for await (const chunk of runtime.chat({ reviewOnly: true, bot: { ...bot, effort: 'high' }, model: 'claude-sonnet-full-id', signal: new AbortController().signal,
      messages: [{ role: 'user', content: 'Hello', at: 0 }] })) chunks.push(chunk)
    const args = readFileSync(join(dir, 'effort-claude.args'), 'utf8')
    expect(args.includes('--effort\nhigh')).toBe(supported)
    expect(chunks).toContainEqual({ type: 'identity', identity: { model: '', ...(supported ? { effort: 'high' } : { effortUnavailable: true }) } })
  } finally { await ctx.fiber.dispose() }
})

it('applies the catalog’s stepped-down Codex effort to the launched CLI', async () => {
  fakeCli('effort-codex', `
cat >/dev/null
echo '{"type":"session_config","model":"reported-codex"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"OK"}}'
`)
  const vendor = { ...CODEX, binary: 'effort-codex',
    modelCatalog: async () => [{ slug: 'thinking', displayName: 'Thinking', contextWindow: 10000, effortLevels: ['low', 'high'] }],
    account: async () => ({ signedIn: true, detail: '', models: ['thinking'], defaultModel: 'thinking' }) }
  const ctx = await core([vendor])
  try {
    const runtime = ctx.runtimes.get('codex')!
    await runtime.status()
    const chunks: RuntimeChunk[] = []
    for await (const chunk of runtime.chat({ bot: { ...bot, runtime: 'codex', effort: 'ultra' }, model: 'thinking',
      signal: new AbortController().signal, messages: [{ role: 'user', content: 'Hello', at: 0 }] })) chunks.push(chunk)
    expect(readFileSync(join(dir, 'effort-codex.args'), 'utf8')).toContain('model_reasoning_effort="high"')
    expect(chunks).toContainEqual({ type: 'identity', identity: { model: '', effort: 'high' } })
    expect(chunks).toContainEqual({ type: 'identity', identity: { model: 'reported-codex', modelSource: 'reported' } })
  } finally { await ctx.fiber.dispose() }
})
