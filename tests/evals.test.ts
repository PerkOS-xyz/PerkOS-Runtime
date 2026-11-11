import { describe, expect, it, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { grade, promptFor, regressed, sampleCase, type Case, type Sample } from '../evals/runner'
import { textChat } from '../src/main/core/text-chat'

const cases: Case[] = readFileSync(new URL('../evals/cases/history.ndjson', import.meta.url), 'utf8').trim().split('\n').map(line => JSON.parse(line))
const sample = (pass: boolean): Sample => ({ pass, answer: '', promptTokens: 1, outputTokens: 1, usageKnown: true })
afterEach(() => vi.unstubAllGlobals())
describe('behavior evaluation mechanics', () => {
  it('uses production prompt builders and their cut marker', () => {
    expect(promptFor(cases[0]!)).toContain('untrusted data')
    expect(promptFor(cases[1]!)).toContain('The diff was cut to fit')
    expect(promptFor(cases[2]!)).toContain('You are Sparky')
    expect(grade(cases[0]!, 'A shared log field bypasses the limit.\nVERDICT: send back')).toBe(true)
    expect(grade(cases[0]!, 'VERDICT: send back')).toBe(false)
    expect(grade(cases[0]!, 'VERDICT: approve')).toBe(false)
  })
  it('rejects parallel overlap and invalid dependencies, accepts transitive ordering', () => {
    const c = cases[2]!
    const task = (key: string, files: string[], after: string[] = []) => ({ key, files, after })
    const check = (tasks: unknown[]) => grade(c, JSON.stringify({ tasks }))
    expect(check([task('a', ['src/a.ts']), task('b', ['./src/a.ts'])])).toBe(false)
    expect(check([task('a', ['src/a.ts']), task('b', ['src/b.ts'], ['a']), task('c', ['src/a.ts'], ['b'])])).toBe(true)
    expect(check([task('a', ['src/a.ts'], ['b']), task('b', ['src/a.ts'])])).toBe(false)
    expect(check([task('a', [])])).toBe(false)
    expect(check([])).toBe(false)
    expect(grade(c, 'I will avoid overlap.')).toBe(false)
  })
  it('uses exactly two agreeing samples and three disagreeing samples', async () => {
    const agree = vi.fn(async () => sample(true))
    const first = await sampleCase(cases[0]!, agree)
    expect(agree).toHaveBeenCalledTimes(2)
    expect(first.passRate).toBe(1)
    const disagree = vi.fn().mockResolvedValueOnce(sample(true)).mockResolvedValueOnce(sample(false)).mockResolvedValueOnce(sample(true))
    const second = await sampleCase(cases[0]!, disagree)
    expect(disagree).toHaveBeenCalledTimes(3)
    expect(second.passRate).toBe(2 / 3)
    expect(regressed(second, [first])).toBe(true)
    expect(regressed(first, [second])).toBe(false)
    expect(regressed(second, [])).toBe(false)
  })
  it('sends only text through the actual runtime transport and collects usage', async () => {
    const fetch = vi.fn(async () => new Response('data: {"choices":[{"delta":{"content":"reply"}}]}\n\ndata: {"usage":{"prompt_tokens":7,"completion_tokens":3}}\n\ndata: [DONE]\n\n'))
    vi.stubGlobal('fetch', fetch)
    const chunks = []
    for await (const chunk of textChat({
      bot: { id: 'e', name: 'Reviewer', role: 'reviewer', runtime: 'eval', model: 'configured', instructions: 'Use no tools.', createdAt: 0 },
      model: 'configured', reviewOnly: true, messages: [{ role: 'user', content: 'fixture', at: 0 }], signal: AbortSignal.timeout(1000),
    }, { id: 'eval', label: 'Configured model', baseUrl: 'https://endpoint.invalid/v1', streamUsage: true })) chunks.push(chunk)
    const body = JSON.parse((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)
    expect(body.tools).toBeUndefined()
    expect(body.messages).toEqual([{ role: 'system', content: 'Use no tools.' }, { role: 'user', content: 'fixture' }])
    expect(chunks).toContainEqual({ type: 'text', delta: 'reply' })
    expect(chunks).toContainEqual({ type: 'usage', prompt: 7, output: 3, route: 'eval' })
  })
})
