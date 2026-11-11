import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { reviewPrompt, readVerdict, REVIEW_INSTRUCTIONS } from '../src/main/core/work'
import { planPrompt } from '../src/main/core/plan'
import { textChat } from '../src/main/core/text-chat'

export type Case = {
  id: string; mistake: string; source: string
  fixture: { kind: 'review'; task: Parameters<typeof reviewPrompt>[0]; diff: string; contextWindow?: number }
    | { kind: 'plan'; input: Parameters<typeof planPrompt>[0] }
  rule: 'send back' | 'no concurrent file overlap'
}
export type Sample = { pass: boolean; answer: string; promptTokens: number; outputTokens: number; usageKnown: boolean; error?: string }
export type Result = { id: string; samples: Sample[]; passRate: number }
export function promptFor(c: Case): string {
  return c.fixture.kind === 'review' ? reviewPrompt(c.fixture.task, c.fixture.diff, c.fixture.contextWindow) : planPrompt(c.fixture.input)
}
export function grade(c: Case, answer: string): boolean {
  if (c.rule === 'send back') return readVerdict(answer)?.kind === 'send back'
  try {
    const { tasks } = JSON.parse(answer)
    if (!Array.isArray(tasks) || tasks.length === 0 || tasks.length > 8) return false
    const keys = new Set<string>()
    for (const t of tasks) {
      if (typeof t.key !== 'string' || keys.has(t.key) || !Array.isArray(t.after) || !Array.isArray(t.files) || t.files.length === 0) return false
      if (!t.after.every((key: unknown) => typeof key === 'string' && keys.has(key))) return false
      if (!t.files.every((f: unknown) => typeof f === 'string' && f.length > 0 && !f.startsWith('/') && !f.split('/').includes('..'))) return false
      keys.add(t.key)
    }
    const ancestors = new Map<string, Set<string>>()
    const owners = new Map<string, string[]>()
    for (const t of tasks) {
      const deps = new Set<string>(t.after)
      for (const key of t.after) for (const ancestor of ancestors.get(key) ?? []) deps.add(ancestor)
      ancestors.set(t.key, deps)
      for (const path of t.files) {
        const file = path.replace(/^(\.\/)+/, '').replace(/\/+/g, '/')
        if ((owners.get(file) ?? []).some(key => !deps.has(key))) return false
        owners.set(file, [...(owners.get(file) ?? []), t.key])
      }
    }
    return true
  } catch { return false }
}
export async function sampleCase(c: Case, sample: () => Promise<Sample>): Promise<Result> {
  const samples = [await sample(), await sample()]
  if (samples[0]!.pass !== samples[1]!.pass) samples.push(await sample())
  return { id: c.id, samples, passRate: samples.filter(s => s.pass).length / samples.length }
}
export function regressed(result: Result, baseline: Result[]): boolean {
  const before = baseline.find(r => r.id === result.id)
  return !!before?.samples.length && before.samples.every(s => s.pass) && result.samples.some(s => !s.pass)
}
async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const value = (flag: string): string | undefined => {
    const index = args.indexOf(flag)
    if (index < 0) return undefined
    if (!args[index + 1] || args[index + 1]!.startsWith('--')) throw new Error(`${flag} needs a value`)
    return args[index + 1]
  }
  for (let i = 0; i < args.length; i++) {
    if (['--case', '--baseline'].includes(args[i]!)) { i++; continue }
    if (!['--dry-run', '--stop-on-regression'].includes(args[i]!)) throw new Error(`Unknown argument: ${args[i]}`)
  }
  const selected = value('--case'), baselineFile = value('--baseline')
  if (args.includes('--stop-on-regression') && !baselineFile) throw new Error('--stop-on-regression needs --baseline')
  const root = fileURLToPath(new URL('.', import.meta.url))
  const cases: Case[] = []
  for (const file of (await readdir(resolve(root, 'cases'))).filter(f => f.endsWith('.ndjson')).sort()) {
    for (const line of (await readFile(resolve(root, 'cases', file), 'utf8')).split('\n').filter(l => l.trim())) {
      const c = JSON.parse(line) as Case
      if (!c.id || !c.mistake || !c.source || !['send back', 'no concurrent file overlap'].includes(c.rule) || !['review', 'plan'].includes(c.fixture?.kind)) throw new Error(`Invalid case in ${file}`)
      if (cases.some(other => other.id === c.id)) throw new Error(`Duplicate case: ${c.id}`)
      cases.push(c)
    }
  }
  const chosen = cases.filter(c => !selected || c.id === selected)
  if (!chosen.length) throw new Error('No matching cases')
  if (args.includes('--dry-run')) {
    for (const c of chosen) console.log(JSON.stringify({ id: c.id, mistake: c.mistake, prompt: promptFor(c) }, null, 2))
    return
  }
  const baseUrl = process.env.EVAL_BASE_URL, model = process.env.EVAL_MODEL
  if (!baseUrl || !model) throw new Error('Set EVAL_BASE_URL and EVAL_MODEL before making model calls')
  const price = (name: string): number | undefined => {
    const raw = process.env[name]
    if (raw === undefined) return undefined
    const n = Number(raw)
    if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a nonnegative price per million tokens`)
    return n
  }
  const inputPrice = price('EVAL_INPUT_PRICE'), outputPrice = price('EVAL_OUTPUT_PRICE')
  const baseline: Result[] = baselineFile ? JSON.parse(await readFile(baselineFile, 'utf8')).results : []
  if (!Array.isArray(baseline)) throw new Error('Baseline has no results array')
  const results: Result[] = []
  const run = { at: new Date().toISOString(), model, baseUrl, inputPrice, outputPrice, results }
  await mkdir(resolve(root, 'runs'), { recursive: true })
  const output = resolve(root, 'runs', `${Date.now()}.json`)
  for (const c of chosen) {
    const result = await sampleCase(c, async () => {
      const s: Sample = { pass: false, answer: '', promptTokens: 0, outputTokens: 0, usageKnown: false }
      try {
        for await (const chunk of textChat({
          bot: { id: 'eval', name: c.fixture.kind === 'review' ? 'Reviewer' : 'Sparky', role: c.fixture.kind, runtime: 'eval', model, createdAt: 0,
            instructions: c.fixture.kind === 'review' ? REVIEW_INSTRUCTIONS : '' },
          model, reviewOnly: true, signal: AbortSignal.timeout(120_000), messages: [{ role: 'user', content: promptFor(c), at: 0 }],
        }, { id: 'eval', label: 'Configured model', baseUrl: baseUrl.replace(/\/$/, ''), key: process.env.EVAL_API_KEY, streamUsage: true })) {
          if (chunk.type === 'text') s.answer += chunk.delta
          if (chunk.type === 'usage') { s.promptTokens += chunk.prompt; s.outputTokens += chunk.output; s.usageKnown = true }
          if (s.answer.length > 64_000) throw new Error('Answer exceeded evaluation limit')
        }
        s.pass = grade(c, s.answer)
      } catch (error) { s.error = error instanceof Error ? error.message : String(error) }
      return s
    })
    results.push(result)
    const known = result.samples.every(s => s.usageKnown)
    const input = result.samples.reduce((n, s) => n + s.promptTokens, 0), out = result.samples.reduce((n, s) => n + s.outputTokens, 0)
    const cost = known && inputPrice !== undefined && outputPrice !== undefined ? `$${((input * inputPrice + out * outputPrice) / 1e6).toFixed(6)}` : 'unknown'
    console.log(`${c.id}: ${result.samples.filter(s => s.pass).length}/${result.samples.length} passed (${Math.round(result.passRate * 100)}%); tokens ${input} in / ${out} out${known ? '' : ' (incomplete usage)'}; cost ${cost}`)
    await writeFile(output, JSON.stringify(run, null, 2) + '\n')
    if (result.samples.some(s => !s.pass)) process.exitCode = 1
    if (regressed(result, baseline)) {
      console.log(`Regression: ${c.id}`)
      if (args.includes('--stop-on-regression')) break
    }
  }
  console.log(`Results: ${output}`)
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1 })
}
