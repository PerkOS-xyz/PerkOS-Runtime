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

function responseFor(answers: string[]) {
  return (_request: Parameters<RequestListener>[0], response: Parameters<RequestListener>[1]) => {
    const content = answers.shift()
    if (content === undefined) {
      response.writeHead(500).end()
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
    response.write('data: {"usage":{"prompt_tokens":12,"completion_tokens":4}}\n\n')
    response.end('data: [DONE]\n\n')
  }
}

const args = (endpoint: string) => [
  'scripts/measure-local-inference.mjs', '--endpoint', endpoint, '--model', 'fixture', '--engine', 'fixture',
]

it('records a comparable outcome for each Desk scenario', async () => {
  const answers = ['WARMUP', 'Hello', 'P3', 'CALL,EMAIL,FILE']
  await withEndpoint(responseFor(answers), async endpoint => {
    const result = await exec(process.execPath, [...args(endpoint), '--desk-suite', '--context', '32768', '--quantization', 'Q4_K_M'])
    expect(JSON.parse(result.stdout)).toMatchObject({
      workload: 'perkos-desk-v1', contextTokens: 32768, quantization: 'Q4_K_M',
      samples: ['development-edit', 'support-triage', 'operations-order'].map(id => ({
        id, expectedResult: true, firstContentMs: expect.any(Number), completionTokens: 4, endToEndCompletionTokensPerSecond: expect.any(Number),
      })),
    })
    expect(answers).toEqual([])
  })
})

it('keeps the original single-workload report and flags a wrong answer', async () => {
  await withEndpoint(responseFor(['WARMUP', 'Goodbye']), async endpoint => {
    await expect(exec(process.execPath, args(endpoint))).rejects.toMatchObject({
      code: 1, stdout: expect.stringContaining('"expectedResult": false'),
    })
  })
})
