import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runCli } from '../src/main/core/cli'
import { DSH, VENDORS, type AgentInput } from '../src/main/plugins/runtime-subscriptions/vendors'
import type { RuntimeStatus } from '../src/shared/contract'
import { handbookFor, handbookWhole } from '../src/shared/handbook'
import { supportsReview } from '../src/shared/review'
import { modelAdvice } from '../src/shared/setup'

vi.mock('../src/main/core/cli', () => ({ runCli: vi.fn() }))

const keyName = 'DEEPSEEK_API_KEY'
const fakeKey = 'test-secret-api-key'
const turn: AgentInput = { system: 'Be brief.', prompt: '--hello', model: '', cwd: '/repo', access: 'ask' }

beforeEach(() => {
  vi.stubEnv(keyName, undefined)
  vi.mocked(runCli).mockReset().mockResolvedValue({ code: 0, stdout: '0.2.2-rc.5', stderr: '' })
})

afterEach(() => vi.unstubAllEnvs())

it.each([undefined, 'session-1'])('sends the task on stdin with workspace-write agent permissions and no resume flag (session %s)', sessionId => {
  vi.stubEnv(keyName, fakeKey)
  const input = sessionId === undefined ? turn : { ...turn, sessionId }
  const chat = DSH.chat(input)
  const agent = DSH.agent?.(input)
  expect(chat).toEqual({ args: ['--profile', 'headless', '--json', '-'], stdin: 'Be brief.\n\n--hello' })
  expect(agent).toEqual({
    args: ['--profile', 'headless', '--json', '--permission-mode', 'workspace-write', '--approval-policy', 'never', '-'],
    stdin: chat.stdin,
  })
  expect(JSON.stringify([chat, agent])).not.toContain(fakeKey)
})

it('reports that model selection is unavailable for headless turns', () => {
  expect(() => DSH.chat({ ...turn, model: 'deepseek-reasoner' })).toThrow('Model selection is unavailable')
  expect(() => DSH.agent?.({ ...turn, model: 'deepseek-reasoner' })).toThrow('Model selection is unavailable')
})

it.each(['completed', { kind: 'completed' }])('emits the final answer once from headless events with reason %j', reason => {
  const lines = [
    '{"type":"session","sessionId":"session-1","cwd":"/repo"}',
    '{"type":"status","phase":"turn_start"}',
    '{"type":"thinking","text":"I can answer briefly."}',
    '{"type":"text","text":"Hello"}',
    '{"type":"status","phase":"turn_end"}',
    JSON.stringify({ type: 'final', sessionId: 'session-1', reason, text: 'Hello!' }),
  ]
  const state = { streamed: false }
  expect(lines.flatMap(line => DSH.read(JSON.parse(line), state))).toEqual([{ type: 'text', delta: 'Hello!' }])
})

it('reports errors from the CLI or an unsuccessful final event', () => {
  const read = (line: string) => DSH.read(JSON.parse(line), { streamed: false })
  expect(() => read('{"type":"error","message":"Authentication failed"}')).toThrow('Authentication failed')
  expect(() => read('{"type":"final","reason":{"kind":"error","message":"Turn failed"},"text":"Partial answer"}')).toThrow('Turn failed')
})

it('checks the installed CLI version and exposes only the key name and sign-in status', async () => {
  const noKey = await DSH.account('/test/dsh', {})
  expect(noKey).toMatchObject({ signedIn: false, fix: expect.stringContaining(keyName) })

  vi.stubEnv(keyName, fakeKey)
  const names = DSH.signInEnv(process.env)
  const withKey = await DSH.account('/test/dsh', {})
  const emptyKey = await DSH.account('/test/dsh', { [keyName]: '' })
  expect(names).toEqual([keyName])
  expect(withKey).toMatchObject({ signedIn: true, models: [], defaultModel: '' })
  expect(emptyKey).toMatchObject({ signedIn: false })
  expect(JSON.stringify([noKey, withKey, emptyKey, names])).not.toContain(fakeKey)
  expect(runCli).toHaveBeenLastCalledWith('/test/dsh', ['--version'], undefined, { [keyName]: undefined })

  vi.mocked(runCli).mockResolvedValueOnce({ code: null, stdout: '', stderr: fakeKey })
  await expect(DSH.account('/test/dsh', {})).rejects.toThrow(/^DeepSeek Harness version check failed\.$/)
})

it('offers dsh alongside the other subscriptions and uses Grok’s handbook policy', () => {
  const status = (id: string, state: RuntimeStatus['state']): RuntimeStatus => ({
    id, state, label: id, where: '', local: false, subscription: true, detail: '', models: [], defaultModel: '',
    cli: { installed: true, signedIn: true, connected: state === 'ready', login: '' },
    actions: [{ id: 'connect', label: 'Connect' }],
  })
  expect(VENDORS.map(vendor => vendor.id)).toEqual(['claude-code', 'codex', 'grok', 'dsh'])
  expect(modelAdvice([status('dsh', 'needs-setup')], true)).toMatchObject({ kind: 'connect', runtime: { id: 'dsh' } })
  expect(modelAdvice([status('free', 'ready'), status('dsh', 'ready')], true)).toMatchObject({ runtime: { id: 'dsh' } })
  expect(modelAdvice([status('dsh', 'ready'), status('grok', 'ready')], true)).toMatchObject({ runtime: { id: 'grok' } })
  const asked = 'Can I create a note from my phone?'
  const windows = { platform: 'win32', arch: 'x64' }
  expect(handbookFor('dsh', asked, [], { platform: 'darwin', arch: 'arm64' })).toBe(handbookWhole())
  expect(handbookFor('dsh', asked, [], windows)).toBe(handbookFor('grok', asked, [], windows))
  expect(supportsReview('dsh')).toBe(false)
})
