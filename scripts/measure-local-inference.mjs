import { execFile } from 'node:child_process'
import { totalmem } from 'node:os'
import { performance } from 'node:perf_hooks'
import { parseArgs, promisify } from 'node:util'

const run = promisify(execFile)
const { values } = parseArgs({ options: {
  endpoint: { type: 'string' },
  model: { type: 'string' },
  engine: { type: 'string' },
  pid: { type: 'string' },
  'desk-suite': { type: 'boolean' },
  context: { type: 'string' },
  quantization: { type: 'string' },
  help: { type: 'boolean' },
} })

const development = {
  id: 'development-edit',
  prompt: "A greeting button sets output.textContent = 'Goodbye'. The requested result is Hello. Reply with the exact replacement text alone.",
  expected: 'Hello',
}
const deskCases = [
  development,
  {
    id: 'support-triage',
    prompt: 'Use P1 for an outage affecting everyone, P2 for a blocker without a workaround, and P3 when a workaround exists. One person cannot export a report, but a second browser exports it successfully. Reply with the exact priority code alone.',
    expected: 'P3',
  },
  {
    id: 'operations-order',
    prompt: 'Today is Tuesday. Email the invoice by Wednesday noon, call the driver by Tuesday 15:00, and file the receipt by Friday. Reply with only the task codes EMAIL, CALL, FILE sorted by deadline, joined by commas with no spaces.',
    expected: 'CALL,EMAIL,FILE',
  },
]
if (values.help || !values.endpoint || !values.model || !values.engine) {
  console.log('Usage: node scripts/measure-local-inference.mjs --endpoint http://127.0.0.1:PORT/v1 --model MODEL --engine LABEL [--pid PID] [--desk-suite] [--context TOKENS] [--quantization FORMAT]')
  process.exitCode = values.help ? 0 : 1
} else {
  await compareReadyEndpoint(values)
}

async function compareReadyEndpoint({ endpoint, model, engine, pid, context, quantization, 'desk-suite': deskSuite }) {
  const base = new URL(endpoint)
  if (base.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(base.hostname) ||
      base.username || base.password || base.search || base.hash || !/^\/v1\/?$/.test(base.pathname)) {
    throw new Error('Use a loopback HTTP endpoint ending in /v1, without credentials or query parameters.')
  }
  if (pid !== undefined && !/^[1-9]\d*$/.test(pid)) throw new Error('Provide a numeric process ID.')
  const contextTokens = context === undefined ? undefined : Number(context)
  if (context !== undefined && (!/^[1-9]\d*$/.test(context) || !Number.isSafeInteger(contextTokens))) {
    throw new Error('Specify the serving engine’s configured context as a positive token count.')
  }
  const url = new URL('/v1/chat/completions', base)
  const headers = { 'Content-Type': 'application/json' }
  if (process.env.PERKOS_BENCH_TOKEN) headers.Authorization = 'Bearer ' + process.env.PERKOS_BENCH_TOKEN
  const warmup = await measure(url, headers, model, 'Reply with WARMUP only.', 'WARMUP')
  const baselineRss = await rss(pid)
  let peakRss = baselineRss
  let pending
  const sampler = pid === undefined ? undefined : setInterval(() => {
    if (pending) return
    pending = rss(pid).then(value => {
      if (value !== null) peakRss = Math.max(peakRss ?? 0, value)
    }).finally(() => { pending = undefined })
  }, 200)
  const samples = []
  try {
    for (const { id, prompt, expected } of deskSuite ? deskCases : [development]) {
      samples.push({ id, ...await measure(url, headers, model, prompt, expected) })
    }
  } finally {
    clearInterval(sampler)
    await pending
    const finalRss = await rss(pid)
    if (finalRss !== null) peakRss = Math.max(peakRss ?? 0, finalRss)
  }
  const { id: _developmentId, ...singleSample } = samples[0]
  console.log(JSON.stringify({
    workload: deskSuite ? 'perkos-desk-v1' : 'local-greeting-v1',
    model, engine, system: { platform: process.platform, arch: process.arch, memoryBytes: totalmem() },
    ...(contextTokens === undefined ? {} : { contextTokens }),
    ...(quantization === undefined ? {} : { quantization }),
    warmup,
    ...(deskSuite ? { samples } : { sample: singleSample }),
    ...(pid === undefined ? {} : { processRssKiB: { before: baselineRss, peakObserved: peakRss } }),
  }, null, 2))
  if (samples.some(sample => !sample.expectedResult)) process.exitCode = 1
}

async function rss(pid) {
  if (pid === undefined || process.platform === 'win32') return null
  try {
    const { stdout } = await run('ps', ['-p', pid, '-o', 'rss='], { timeout: 1000 })
    const value = Number(stdout.trim())
    return Number.isFinite(value) && value > 0 ? value : null
  } catch { return null }
}

async function measure(url, headers, model, prompt, expected) {
  const started = performance.now()
  const response = await fetch(url, {
    method: 'POST', redirect: 'error', headers, signal: AbortSignal.timeout(45_000),
    body: JSON.stringify({
      model, messages: [{ role: 'user', content: prompt }], temperature: 0, max_tokens: 96,
      stream: true, stream_options: { include_usage: true },
      reasoning_effort: 'none', chat_template_kwargs: { enable_thinking: false },
    }),
  })
  if (!response.ok || !response.body) throw new Error(`The local endpoint returned HTTP ${response.status}.`)
  let firstContentMs = null
  let answer = ''
  let usage
  let finished = false
  let pending = ''
  const decoder = new TextDecoder()
  for await (const bytes of response.body) {
    pending += decoder.decode(bytes, { stream: true })
    const lines = pending.split('\n')
    pending = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (data === '[DONE]') {
        finished = true
        continue
      }
      if (!data) continue
      const event = JSON.parse(data)
      if (event.error) throw new Error('The local endpoint reported a streaming error.')
      const content = event.choices?.[0]?.delta?.content
      if (typeof content === 'string' && content !== '') {
        firstContentMs ??= Math.round(performance.now() - started)
        answer += content
      }
      if (event.usage) usage = event.usage
    }
  }
  if (!finished || firstContentMs === null) throw new Error('The endpoint did not complete a response with visible text.')
  const elapsed = performance.now() - started
  const totalMs = Math.round(elapsed)
  const completionTokens = usage?.completion_tokens ?? null
  return {
    firstContentMs, totalMs, expectedResult: answer.trim() === expected,
    promptTokens: usage?.prompt_tokens ?? null, completionTokens,
    endToEndCompletionTokensPerSecond: completionTokens === null || elapsed <= 0 ? null : completionTokens * 1000 / elapsed,
  }
}
