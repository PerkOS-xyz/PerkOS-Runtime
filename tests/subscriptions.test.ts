import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Bot } from '../src/shared/contract'
import type { RuntimeChunk } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import * as subscriptions from '../src/main/plugins/runtime-subscriptions'
import { CLAUDE_CODE, CODEX, GROK, type Vendor } from '../src/main/plugins/runtime-subscriptions/vendors'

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
  rmSync(dir, { recursive: true, force: true })
})

/** A stand-in CLI on PATH: a shell script that records its arguments and stdin. */
function fakeCli(name: string, script: string): void {
  const file = join(bin, name)
  mkdirSync(bin, { recursive: true })
  writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/${name}.args"\n${script}\n`)
  chmodSync(file, 0o755)
}

const as = (vendor: Vendor, binary: string): Vendor => ({ ...vendor, binary })

async function core(vendors: Vendor[]): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(subscriptions, { dataDir: dir, vendors })
  return ctx
}

const bot: Bot = { id: 'b1', name: 'Scout', role: 'researcher', runtime: 'claude-code', model: '', instructions: 'Be brief.', createdAt: 0 }

async function answer(ctx: Context, id: string, model = ''): Promise<string> {
  let text = ''
  const chunks: AsyncIterable<RuntimeChunk> = ctx.runtimes.get(id)?.chat({
    bot, model, signal: new AbortController().signal,
    messages: [{ role: 'user', content: 'hi', at: 0 }, { role: 'assistant', content: 'hello', at: 1 }, { role: 'user', content: '-what next?', at: 2 }],
  }) ?? (async function* () {})()
  for await (const chunk of chunks) if (chunk.type === 'text') text += chunk.delta
  return text
}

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
echo '{"type":"item.completed","item":{"type":"agent_message","text":"From Codex"}}'
echo '{"type":"turn.completed","usage":{}}'`)
    fakeCli('fake-grok', `echo "You are not authenticated."; echo "Default model: grok-4.6"; echo "  * grok-4.6 (default)"`)
    const ctx = await core([as(CODEX, 'fake-codex'), as(GROK, 'fake-grok')])
    expect((await ctx.runtimes.get('codex')?.status())?.detail).toContain('Signed in with ChatGPT.')
    expect(await answer(ctx, 'codex')).toBe('From Codex')
    expect(readFileSync(join(dir, 'fake-codex.args'), 'utf8').split('\n')).toEqual(expect.arrayContaining(['exec', '--json', '--sandbox', 'read-only', '-']))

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
    await expect(answer(ctx, 'grok')).rejects.toThrow('Not signed in. Run grok login.')
    expect(readFileSync(join(dir, 'fake-grok.args'), 'utf8')).toContain('--single=The conversation so far:')

    const missing = await ctx.runtimes.get('claude-code')?.status()
    expect(missing?.state).toBe('unavailable')
    expect(missing?.actions[0]?.href).toBe('https://docs.claude.com/en/docs/claude-code/setup')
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
    expect(old?.detail).toContain('Run `claude update`')
    expect(old?.actions.map(action => action.id)).toEqual(['check'])
    await ctx.fiber.dispose()
  })
})
