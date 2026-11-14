/**
 * A turn of a subscription runs the vendor's program without the secrets of the app's environment, except that
 * program's own sign-in; and the app says once, by name, what it keeps from agents.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Bot } from '../src/shared/contract'
import { Runtimes } from '../src/main/core/runtimes'
import * as subscriptions from '../src/main/plugins/runtime-subscriptions'
import { CLAUDE_CODE, CODEX, type Vendor } from '../src/main/plugins/runtime-subscriptions/vendors'

let dir: string
const PATH = process.env['PATH']

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-turn-secrets-'))
  mkdirSync(join(dir, 'bin'))
  process.env['PATH'] = `${join(dir, 'bin')}${delimiter}${PATH ?? ''}`
})

afterEach(() => {
  process.env['PATH'] = PATH
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

/** A stand-in for a vendor's program: signed in, and each turn writes down which of these variables it was given. */
function standIn(name: string, turn: string): void {
  const file = join(dir, 'bin', name)
  writeFileSync(file, `#!/bin/sh
if [ "$1" = "auth" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}'; exit 0; fi
if [ "$1" = "login" ]; then echo 'Logged in using ChatGPT'; exit 0; fi
if [ "$1" = "--version" ]; then echo '2.1.0'; exit 0; fi
printf 'npm=%s anthropic=%s openai=%s aws=%s\\n' "\${NPM_TOKEN:+given}" "\${ANTHROPIC_API_KEY:+given}" "\${OPENAI_API_KEY:+given}" "\${AWS_SECRET_ACCESS_KEY:+given}" >> "${dir}/${name}.seen"
${turn}
`)
  chmodSync(file, 0o755)
}

const bot: Bot = { id: 'b1', name: 'Scout', role: 'researcher', runtime: 'claude-code', model: '', instructions: 'Be brief.', createdAt: 0 }

async function turn(ctx: Context, id: string): Promise<void> {
  const chunks = ctx.runtimes.get(id)?.chat({ bot, model: '', signal: new AbortController().signal, messages: [{ role: 'user', content: 'hi', at: 0 }] })
  if (chunks === undefined) throw new Error(`No runtime ${id}`)
  for await (const _chunk of chunks) { /* run it to the end */ }
}

it('gives each vendor\'s program its own sign-in from the app\'s environment and no other secret', async () => {
  standIn('seen-claude', `echo '{"type":"result","subtype":"success","is_error":false,"result":"OK"}'`)
  standIn('seen-codex', `echo '{"type":"thread.started"}'\necho '{"type":"item.completed","item":{"type":"agent_message","text":"OK"}}'\necho '{"type":"turn.completed","usage":{}}'`)
  vi.stubEnv('NPM_TOKEN', 'npm-value')
  vi.stubEnv('ANTHROPIC_API_KEY', 'anthropic-value')
  vi.stubEnv('OPENAI_API_KEY', 'openai-value')
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'aws-value')
  const vendors: Vendor[] = [{ ...CLAUDE_CODE, binary: 'seen-claude' }, { ...CODEX, binary: 'seen-codex' }]
  writeFileSync(join(dir, 'subscriptions.json'), JSON.stringify({ connected: vendors.map(vendor => vendor.id) }))
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(subscriptions, { dataDir: dir, vendors })
  const seen = (name: string): string => readFileSync(join(dir, `${name}.seen`), 'utf8').trim().split('\n').at(-1) ?? ''
  try {
    await turn(ctx, 'claude-code')
    expect(seen('seen-claude')).toBe('npm= anthropic=given openai= aws=')
    await turn(ctx, 'codex')
    expect(seen('seen-codex')).toBe('npm= anthropic= openai=given aws=')
    // The app itself still has them all.
    expect(process.env['NPM_TOKEN']).toBe('npm-value')
  } finally { await ctx.fiber.dispose() }
})

it('gives a turn the cloud account\'s keys only with the program\'s switch on, and no key of the app\'s when the agents have a sign-in of their own', async () => {
  standIn('seen-claude', `echo '{"type":"result","subtype":"success","is_error":false,"result":"OK"}'`)
  vi.stubEnv('ANTHROPIC_API_KEY', 'anthropic-value')
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'aws-value')
  const vendors: Vendor[] = [{ ...CLAUDE_CODE, binary: 'seen-claude' }]
  writeFileSync(join(dir, 'subscriptions.json'), JSON.stringify({ connected: ['claude-code'] }))
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(subscriptions, { dataDir: dir, vendors })
  const seen = (): string => readFileSync(join(dir, 'seen-claude.seen'), 'utf8').trim().split('\n').at(-1) ?? ''
  try {
    await turn(ctx, 'claude-code')
    expect(seen()).toBe('npm= anthropic=given openai= aws=')
    // The switch is read from the app's environment when the turn starts.
    vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '1')
    await turn(ctx, 'claude-code')
    expect(seen()).toBe('npm= anthropic=given openai= aws=given')
    vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '0')
    await turn(ctx, 'claude-code')
    expect(seen()).toBe('npm= anthropic=given openai= aws=')
    // With a sign-in of their own for the agents, the key the app was started with stays with the person.
    await ctx.runtimes.get('claude-code')?.act?.('own-home')
    await turn(ctx, 'claude-code')
    expect(seen()).toBe('npm= anthropic= openai= aws=')
  } finally { await ctx.fiber.dispose() }
})
