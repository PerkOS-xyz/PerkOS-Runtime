import { execFile } from 'node:child_process'
import { createServer, type RequestListener } from 'node:http'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const exec = promisify(execFile)

async function withEndpoint(handler: RequestListener, check: (endpoint: string) => Promise<void>) {
  const server = createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('The benchmark fixture did not get a port.')
  try { await check(`http://127.0.0.1:${address.port}/v1`) }
  finally { await new Promise<void>(resolve => server.close(() => resolve())) }
}

type FixtureStream = string | { content: string; model?: unknown; usageModel?: string; done?: boolean }

function responseFor(answers: FixtureStream[]): RequestListener {
  return async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const answer = answers.shift()
    if (answer === undefined || JSON.parse(body).model !== 'fixture') {
      response.writeHead(500).end()
      return
    }
    const { content, model, usageModel, done = true } = typeof answer === 'string' ? { content: answer } : answer
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.write(`data: ${JSON.stringify({ model, choices: [{ delta: { content } }] })}\n\n`)
    response.write(`data: ${JSON.stringify({ model: usageModel, usage: { prompt_tokens: 12, completion_tokens: 4 } })}\n\n`)
    response.end(done ? 'data: [DONE]\n\n' : undefined)
  }
}

const args = (endpoint: string) => [
  'scripts/measure-local-inference.mjs', '--endpoint', endpoint, '--model', 'fixture', '--engine', 'fixture',
]

it('records a comparable outcome for each Desk scenario', async () => {
  const answers = ['WARMUP', 'Hello', 'P3', 'CALL,EMAIL,FILE'].map(content => ({ content, model: 'fixture' }))
  await withEndpoint(responseFor(answers), async endpoint => {
    const result = await exec(process.execPath, [
      ...args(endpoint), '--desk-suite', '--context', '32768', '--quantization', 'Q4_K_M', '--require-model-identity',
    ])
    expect(JSON.parse(result.stdout)).toMatchObject({
      workload: 'perkos-desk-v1', contextTokens: 32768, quantization: 'Q4_K_M', model: 'fixture',
      modelIdentity: { expectedModel: 'fixture', reportedModels: ['fixture'], required: true, status: 'matched' },
      warmup: { reportedModels: ['fixture'] },
      samples: ['development-edit', 'support-triage', 'operations-order'].map(id => ({
        id, reportedModels: ['fixture'], expectedResult: true, firstContentMs: expect.any(Number),
        completionTokens: 4, endToEndCompletionTokensPerSecond: expect.any(Number),
      })),
    })
    expect(answers).toEqual([])
  })
})

it('sends the request alias while matching the expected canonical model from repeated stream metadata', async () => {
  const answers = ['WARMUP', 'Hello'].map(content => ({ content, model: 'canonical', usageModel: 'canonical' }))
  await withEndpoint(responseFor(answers), async endpoint => {
    const result = await exec(process.execPath, [
      ...args(endpoint), '--require-model-identity', '--expected-reported-model', 'canonical',
    ])
    expect(JSON.parse(result.stdout)).toMatchObject({
      model: 'fixture',
      modelIdentity: { expectedModel: 'canonical', reportedModels: ['canonical'], required: true, status: 'matched' },
      warmup: { reportedModels: ['canonical'] },
      sample: { reportedModels: ['canonical'] },
    })
  })
})

it.each([
  { status: 'unreported', warmup: 'WARMUP', reportedModels: [] },
  { status: 'partial', warmup: { content: 'WARMUP', model: 'fixture' }, reportedModels: ['fixture'] },
])('allows $status identity in legacy runs with an explicit JSON status', async ({ status, warmup, reportedModels }) => {
  await withEndpoint(responseFor([warmup, 'Hello']), async endpoint => {
    const result = await exec(process.execPath, args(endpoint))
    expect(JSON.parse(result.stdout)).toMatchObject({
      modelIdentity: { status, reportedModels, required: false },
      warmup: { reportedModels },
      sample: { reportedModels: [], expectedResult: true },
    })
  })
})

it.each([
  { name: 'absent', warmup: 'WARMUP', sample: 'Hello', strict: true, status: 'unreported' },
  { name: 'absent on warmup', warmup: 'WARMUP', sample: { content: 'Hello', model: 'fixture' }, strict: true, status: 'partial' },
  { name: 'unexpected', warmup: { content: 'WARMUP', model: 'other' }, sample: { content: 'Hello', model: 'other' }, status: 'mismatch' },
  { name: 'different across requests', warmup: { content: 'WARMUP', model: 'fixture' }, sample: { content: 'Hello', model: 'other' }, status: 'inconsistent' },
  { name: 'different across chunks', warmup: 'WARMUP', sample: { content: 'Hello', model: 'fixture', usageModel: 'other' }, status: 'inconsistent' },
  { name: 'malformed', warmup: 'WARMUP', sample: { content: 'Hello', model: 42 }, status: 'invalid' },
])('emits a JSON report and fails when model identity is $name', async ({ warmup, sample, strict, status }) => {
  await withEndpoint(responseFor([warmup, sample]), async endpoint => {
    await expect(exec(process.execPath, [...args(endpoint), ...(strict ? ['--require-model-identity'] : [])]))
      .rejects.toMatchObject({ code: 1, stdout: expect.stringContaining(`"status": "${status}"`) })
  })
})

it('still aborts a stream that did not complete', async () => {
  await withEndpoint(responseFor(['WARMUP', { content: 'Hello', model: 'fixture', done: false }]), async endpoint => {
    await expect(exec(process.execPath, [...args(endpoint), '--require-model-identity'])).rejects.toMatchObject({
      code: 1, stdout: '', stderr: expect.stringContaining('The endpoint did not complete a response with visible text.'),
    })
  })
})

it('keeps the original single-workload report and flags a wrong answer', async () => {
  await withEndpoint(responseFor(['WARMUP', 'Goodbye']), async endpoint => {
    await expect(exec(process.execPath, args(endpoint))).rejects.toMatchObject({
      code: 1, stdout: expect.stringContaining('"expectedResult": false'),
    })
  })
})
