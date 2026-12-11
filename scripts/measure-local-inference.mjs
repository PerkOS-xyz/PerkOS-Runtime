import { execFile } from 'node:child_process'
import { totalmem } from 'node:os'
import { performance } from 'node:perf_hooks'
import { parseArgs, promisify } from 'node:util'

const run = promisify(execFile)
const greeting = {
  id: 'development-edit',
  prompt: "A greeting button sets output.textContent = 'Goodbye'. The requested result is Hello. Reply with the exact replacement text alone.",
  expected: 'Hello',
}
const workloads = {
  'local-greeting-v1': [greeting],
  'perkos-desk-v2': [
    greeting,
    {
      id: 'support-triage',
      prompt: 'A customer reports a locked account. It affects only this customer. Route account access to ACCESS, billing to BILLING, and outages to OUTAGE. Return only the queue name.',
      expected: 'ACCESS',
    },
    {
      id: 'operations-order',
      prompt: 'Three changes are waiting. Revoke the old key after verifying the new key, and verify the new key after publishing it. Use the event IDs PUBLISH, VERIFY and REVOKE. Return one line of space-separated IDs in execution order.',
      expected: 'PUBLISH VERIFY REVOKE',
    },
  ],
}
const { values } = parseArgs({ options: {
  endpoint: { type: 'string' },
  model: { type: 'string' },
  engine: { type: 'string' },
  pid: { type: 'string' },
  workload: { type: 'string', default: 'local-greeting-v1' },
  help: { type: 'boolean' },
} })
if (values.help || !values.endpoint || !values.model || !values.engine || !Object.hasOwn(workloads, values.workload)) {
  console.log('Usage: node scripts/measure-local-inference.mjs --endpoint http://127.0.0.1:PORT/v1 --model MODEL --engine LABEL [--pid PID] [--workload local-greeting-v1|perkos-desk-v2]')
  process.exitCode = values.help ? 0 : 1
} else {
  await compareReadyEndpoint(values)
}

async function compareReadyEndpoint({ endpoint, model, engine, pid, workload }) {
  const base = new URL(endpoint)
  if (base.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(base.hostname) ||
      base.username || base.password || base.search || base.hash || !/^\/v1\/?$/.test(base.pathname)) {
    throw new Error('Use a loopback HTTP endpoint ending in /v1, without credentials or query parameters.')
  }
  if (pid !== undefined && !/^[1-9]\d*$/.test(pid)) throw new Error('Provide a numeric process ID.')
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
  const results = []
  try {
    for (const item of workloads[workload]) {
      results.push(await measure(url, headers, model, item.prompt, item.expected))
    }
  } finally {
    clearInterval(sampler)
    await pending
    const finalRss = await rss(pid)
    if (finalRss !== null) peakRss = Math.max(peakRss ?? 0, finalRss)
  }
  const measurements = workload === 'local-greeting-v1' ? { sample: results[0] } : {
    samples: workloads[workload].map((item, index) => ({ id: item.id, ...results[index] })),
  }
  console.log(JSON.stringify({
    workload, model, engine, system: { platform: process.platform, arch: process.arch, memoryBytes: totalmem() },
    warmup, ...measurements, ...(pid === undefined ? {} : { processRssKiB: { before: baselineRss, peakObserved: peakRss } }),
  }, null, 2))
  if (results.some(result => !result.expectedResult)) process.exitCode = 1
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
      stream: true, stream_options: { include_usage: true }, chat_template_kwargs: { enable_thinking: false },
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
  return {
    firstContentMs, totalMs: Math.round(performance.now() - started), expectedResult: answer.trim() === expected,
    promptTokens: usage?.prompt_tokens ?? null, completionTokens: usage?.completion_tokens ?? null,
  }
}
