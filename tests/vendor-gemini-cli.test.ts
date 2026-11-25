import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runCli } from '../src/main/core/cli'
import { GEMINI_CLI, VENDORS, type AgentInput, type ReadState } from '../src/main/plugins/runtime-subscriptions/vendors'
import type { RuntimeStatus } from '../src/shared/contract'
import { handbookFor, handbookWhole } from '../src/shared/handbook'
import { reviewerModelWarning, supportsReview } from '../src/shared/review'
import { modelAdvice } from '../src/shared/setup'

vi.mock('../src/main/core/cli', () => ({ runCli: vi.fn() }))

const keyName = 'GEMINI_API_KEY'
const homeName = 'GEMINI_CLI_HOME'
const fakeKey = 'fixture-api-key-value'
const fakeToken = 'fixture-oauth-token-value'
const turn: AgentInput = { system: 'Be concise.', prompt: '--hello', model: 'gemini-2.5-pro', cwd: '/repo', access: 'full' }
let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'perkos-gemini-'))
  vi.stubEnv(keyName, undefined)
  vi.stubEnv(homeName, home)
  vi.mocked(runCli).mockReset().mockResolvedValue({ code: 0, stdout: '0.34.0', stderr: '' })
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

it('uses the documented headless flags for chat and Full access agent turns', () => {
  vi.stubEnv(keyName, fakeKey)
  const chat = GEMINI_CLI.chat(turn)
  const agent = GEMINI_CLI.agent?.(turn)
  expect(chat).toEqual({ args: ['--prompt=Be concise.\n\n--hello', '--output-format', 'stream-json', '--approval-mode', 'plan', '--model=gemini-2.5-pro'] })
  expect(agent).toEqual({ args: ['--prompt=Be concise.\n\n--hello', '--output-format', 'stream-json', '--approval-mode', 'yolo', '--model=gemini-2.5-pro'] })
  expect(GEMINI_CLI.chat({ ...turn, model: '' }).args).toEqual(chat.args.slice(0, -1))
  expect(() => GEMINI_CLI.agent?.({ ...turn, access: 'ask' })).toThrow('Full access')
  expect(JSON.stringify([chat, agent])).not.toContain(fakeKey)
})

// JSONL fixtures follow the upstream nonInteractiveCli stream formatter.
it('joins assistant deltas and reports tool progress from stream-json lines', () => {
  const lines = [
    '{"type":"init","session_id":"session-1","model":"gemini-2.5-pro"}',
    '{"type":"message","role":"user","content":"Say hello"}',
    '{"type":"tool_use","tool_name":"read_file","tool_id":"read-1","parameters":{"file_path":"README.md"}}',
    '{"type":"tool_result","tool_id":"read-1","status":"success","output":"README"}',
    '{"type":"error","severity":"warning","message":"A recoverable warning"}',
    '{"type":"message","role":"assistant","content":"Hello","delta":true}',
    '{"type":"message","role":"assistant","content":"!","delta":true}',
    '{"type":"result","status":"success","stats":{"total_tokens":21,"input_tokens":20,"output_tokens":1}}',
  ]
  const state: ReadState = { streamed: false }
  const chunks = lines.flatMap(line => GEMINI_CLI.read(JSON.parse(line), state))
  expect(chunks.map(chunk => chunk.type)).toEqual(['identity', 'tool', 'tool', 'text', 'text'])
  expect(chunks[2]).toMatchObject({ tool: { id: 'read-1', state: 'done', output: 'README' } })
  expect(chunks.flatMap(chunk => chunk.type === 'text' ? [chunk.delta] : []).join('')).toBe('Hello!')
})

it.each([
  ['{"type":"error","severity":"error","message":"Maximum session turns exceeded"}', 'Maximum session turns exceeded'],
  ['{"type":"result","status":"error","error":{"type":"FatalAuthenticationError","message":"Authentication failed"}}', 'Authentication failed'],
])('reports headless failures from %s', (line, message) => {
  expect(() => GEMINI_CLI.read(JSON.parse(line), { streamed: false })).toThrow(message)
})

it('checks installation, the OAuth cache and key presence without exposing credentials', async () => {
  const binary = '/test/gemini'
  const unsigned = await GEMINI_CLI.account(binary)
  vi.stubEnv(keyName, fakeKey)
  const withKey = await GEMINI_CLI.account(binary)
  const separateHome = join(home, 'separate')
  const isolated = await GEMINI_CLI.account(binary, { [homeName]: separateHome })
  const isolatedWithKey = await GEMINI_CLI.account(binary, {
    [homeName]: separateHome,
    get [keyName](): string { throw new Error('Account check must only check key presence') },
  })
  mkdirSync(join(separateHome, '.gemini'), { recursive: true })
  writeFileSync(join(separateHome, '.gemini', 'oauth_creds.json'), JSON.stringify({ access_token: fakeToken }))
  const withGoogle = await GEMINI_CLI.account(binary, { [homeName]: separateHome })
  expect([unsigned.signedIn, withKey.signedIn, isolated.signedIn, isolatedWithKey.signedIn, withGoogle.signedIn])
    .toEqual([false, true, false, true, true])
  expect(withGoogle.detail).toBe('Signed in with Google.')
  expect(GEMINI_CLI.home).toBe(homeName)
  expect(GEMINI_CLI.signInEnv(process.env)).toEqual([keyName])
  expect(runCli).toHaveBeenLastCalledWith(binary, ['--version'], undefined, { [homeName]: separateHome, [keyName]: undefined })
  const output = JSON.stringify([unsigned, withKey, isolated, isolatedWithKey, withGoogle, vi.mocked(runCli).mock.calls])
  expect(output).not.toContain(fakeKey)
  expect(output).not.toContain(fakeToken)
  vi.mocked(runCli).mockResolvedValueOnce({ code: null, stdout: '', stderr: fakeToken })
  await expect(GEMINI_CLI.account(binary)).rejects.toThrow(/^Gemini CLI version check failed\.$/)
})

it('offers Gemini alongside the other subscription runtimes', () => {
  const gemini: RuntimeStatus = {
    id: 'gemini-cli', label: 'Gemini CLI', where: '', state: 'needs-setup', local: false, subscription: true,
    detail: '', models: [], defaultModel: '', cli: { installed: true, signedIn: true, connected: false, login: '' },
    actions: [{ id: 'connect', label: 'Connect' }],
  }
  expect(VENDORS.map(vendor => vendor.id)).toEqual(['claude-code', 'codex', 'grok', 'dsh', 'gemini-cli'])
  expect(modelAdvice([gemini], true)).toMatchObject({ kind: 'connect', runtime: gemini })
  expect(modelAdvice([{ ...gemini, id: 'free', state: 'ready' }, { ...gemini, state: 'ready' }], true))
    .toMatchObject({ runtime: { id: 'gemini-cli' } })
  expect(handbookFor('gemini-cli', '', [], { platform: 'darwin', arch: 'arm64' })).toBe(handbookWhole())
  expect(handbookFor('gemini-cli', '', [], { platform: 'win32', arch: 'x64' }).length).toBeLessThan(handbookWhole().length)
})

it('applies the same reviewer eligibility rule to Gemini CLI and DeepSeek Harness', () => {
  for (const runtime of ['gemini-cli', 'dsh']) {
    const vendor = VENDORS.find(vendor => vendor.id === runtime)!
    expect(supportsReview(vendor.id)).toBe(false)
    expect(reviewerModelWarning('reviewer', vendor.id, vendor.label)).toContain(`${vendor.label} cannot review.`)
    expect(reviewerModelWarning('builder', vendor.id, vendor.label)).toBeUndefined()
  }
})
